import { HEADER, ProblemError, parseOrThrow, registerSseRoute, verifyJwt, type ServiceKit } from '@skylock/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { EdgeConfig } from './config.js';
import type { Forwarder, UpstreamNode, UpstreamResponse } from './domain/forwarder.js';
import { RateLimiter, type AdaptiveLimiter } from './domain/resilience.js';
import type { EdgeMetrics } from './metrics.js';

const eventParams = z.object({ eventId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const txParams = z.object({ txId: z.string().uuid() });
const receiptParams = z.object({ receiptId: z.string().uuid() });

/** Rutas públicas exentas de rate limit (observabilidad y control del laboratorio). */
const RATE_EXEMPT = [
  '/v1/stream',
  '/v1/cluster',
  '/v1/edge/',
  '/v1/chaos/',
  '/v1/topology',
  '/v1/meta',
  '/v1/metrics/',
];

export function registerPublicRoutes(
  kit: ServiceKit,
  config: EdgeConfig,
  fw: Forwarder,
  metrics: EdgeMetrics,
  admission: AdaptiveLimiter | null = null,
): void {
  const { app, clock } = kit;
  const byIp = new RateLimiter(config.RATE_LIMIT_IP_RPS, config.RATE_LIMIT_IP_BURST, clock);
  const byUser = new RateLimiter(config.RATE_LIMIT_RPS, config.RATE_LIMIT_BURST, clock);
  const pricingCache = new Map<string, { body: Record<string, unknown>; at: number }>();

  const limit = (limiter: RateLimiter, key: string, keyType: 'ip' | 'user'): void => {
    const r = limiter.take(key);
    if (!r.ok) {
      metrics.rateLimited.inc({ key_type: keyType });
      throw new ProblemError({
        status: 429,
        code: 'RATE_LIMITED',
        detail: `Rate limit exceeded for ${keyType}`,
        retryAfterMs: r.retryAfterMs,
      });
    }
  };

  // RF-EDGE-07: por IP para todo /v1/* público.
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?')[0] ?? '';
    if (!path.startsWith('/v1/') || RATE_EXEMPT.some((p) => path.startsWith(p))) return;
    limit(byIp, request.ip, 'ip');
  });

  /** JWT HS256 ⇒ X-User-Id; además rate limit por usuario. */
  const authenticate = (request: FastifyRequest): string | null => {
    const auth = request.headers.authorization;
    if (!auth) {
      if (config.AUTH_REQUIRED)
        throw new ProblemError({ status: 401, code: 'UNAUTHORIZED', detail: 'Bearer token required' });
      return null;
    }
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const sub = String(verifyJwt(token, config.JWT_SECRET, Math.floor(clock.now() / 1000)).sub);
    request.ctx.userId = sub;
    limit(byUser, sub, 'user');
    return sub;
  };

  const invoke =
    (
      request: FastifyRequest,
      method: 'GET' | 'POST',
      path: string,
      body?: unknown,
      extra: Record<string, string> = {},
    ) =>
    async (node: UpstreamNode, timeoutMs: number): Promise<UpstreamResponse> => {
      const res = await kit.http.request({
        method,
        url: `${node.url}${path}`,
        timeoutMs,
        ctx: request.ctx,
        // El upstream recibe como presupuesto el de ESTE intento, no el total (RF-EDGE-06).
        headers: { ...extra, [HEADER.deadline]: String(Math.max(1, timeoutMs)) },
        ...(body !== undefined ? { body } : {}),
      });
      return { status: res.status, headers: res.headers, body: res.body };
    };

  const pass = (
    reply: FastifyReply,
    r: { response: UpstreamResponse; attempts: number; node: string },
  ): FastifyReply => {
    const ct = r.response.headers['content-type'];
    if (typeof ct === 'string') void reply.type(ct);
    for (const h of [HEADER.idempotentReplay, 'retry-after', 'x-applied-lsn']) {
      const v = r.response.headers[h];
      if (typeof v === 'string') void reply.header(h, v);
    }
    return reply
      .header('x-edge-attempts', String(r.attempts))
      .header('x-served-by', r.node)
      .status(r.response.status)
      .send(r.response.body);
  };

  const forward = (
    group: string,
    route: string,
    idempotent: boolean,
    deadlineMs: number,
    inv: ReturnType<typeof invoke>,
  ) => {
    metrics.clientRequests.inc({ upstream: group });
    return fw.forward({ group, route, idempotent, deadlineMs, maxAttemptMs: deadlineMs, invoke: inv });
  };

  // ── Reservas (escritura) ─────────────────────────────────────────────────
  app.post('/v1/reservations', async (request, reply) => {
    authenticate(request);
    const key = request.headers[HEADER.idempotencyKey];
    // RF-EDGE-08: sin Idempotency-Key no se acepta (y por tanto jamás se reintenta un POST sin key).
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
      throw new ProblemError({
        status: 400,
        code: 'VALIDATION_ERROR',
        detail: 'Idempotency-Key header (8..128 chars) is required',
      });
    }
    // R-23: rechazo barato y temprano si el sistema ya está en su límite de concurrencia.
    if (admission && !admission.tryAcquire()) {
      metrics.admissionRejected.inc();
      throw new ProblemError({
        status: 503,
        code: 'BACKPRESSURE',
        detail: 'Reservation capacity exhausted, retry later',
        retryAfterMs: admission.retryAfterMs(),
      });
    }
    const t0 = clock.monotonicMs();
    // Señal de sobrecarga = latencia (EWMA) o vencimiento del deadline. Un 5xx RÁPIDO no es
    // sobrecarga (hallazgo de la regresión: contarlo hundía el límite con los errores inyectados de F6
    // y el éxito de RNF-08 caía al 77.7 %).
    let timedOut = false;
    try {
      const r = await forward(
        'booking',
        'POST /v1/reservations',
        true,
        config.DEADLINE_RESERVATION_MS,
        invoke(request, 'POST', '/v1/reservations', request.body, { [HEADER.idempotencyKey]: key }),
      );
      timedOut = r.response.status === 504;
      return pass(reply, r);
    } catch (err) {
      timedOut = !(err instanceof ProblemError) || err.status === 504;
      throw err;
    } finally {
      if (admission) {
        admission.release(clock.monotonicMs() - t0, timedOut);
        metrics.admissionLimit.set(admission.snapshot().limit);
      }
    }
  });

  app.get('/v1/reservations/:txId', async (request, reply) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    return pass(
      reply,
      await forward(
        'booking',
        'GET /v1/reservations/:txId',
        true,
        config.DEADLINE_READ_MS,
        invoke(request, 'GET', `/v1/reservations/${txId}`),
      ),
    );
  });

  // ── Lecturas ─────────────────────────────────────────────────────────────
  app.get('/v1/events/:eventId/seats', async (request, reply) => {
    const { eventId } = parseOrThrow(eventParams, request.params, 'path');
    return pass(
      reply,
      await forward(
        'seat-lock',
        'GET /v1/events/:eventId/seats',
        true,
        config.DEADLINE_READ_MS,
        invoke(request, 'GET', `/v1/events/${eventId}/seats`),
      ),
    );
  });

  /** CH-03: si pricing no responde, se sirve el último precio conocido con `stale: true`. */
  app.get('/v1/events/:eventId/pricing', async (request, reply) => {
    const { eventId } = parseOrThrow(eventParams, request.params, 'path');
    const fromCache = (cause: string) => {
      const c = pricingCache.get(eventId);
      if (!c || clock.now() - c.at > config.PRICING_CACHE_MAX_AGE_MS) return null;
      metrics.staleServed.inc({ upstream: 'pricing' });
      request.log.warn({ eventId, cause }, 'pricing served from edge cache');
      return reply
        .header('x-served-from', 'edge-cache')
        .status(200)
        .send({ ...c.body, stale: true, ageMs: clock.now() - c.at, servedFrom: 'edge-cache' });
    };
    try {
      const r = await forward(
        'pricing',
        'GET /v1/events/:eventId/pricing',
        true,
        config.DEADLINE_READ_MS,
        invoke(request, 'GET', `/v1/pricing/${eventId}`),
      );
      if (r.response.status === 200) {
        pricingCache.set(eventId, { body: r.response.body as Record<string, unknown>, at: clock.now() });
        return pass(reply.header('x-served-from', 'upstream'), r);
      }
      if (r.response.status >= 500) return fromCache(`upstream ${r.response.status}`) ?? pass(reply, r);
      return pass(reply, r);
    } catch (err) {
      const cached = fromCache((err as Error).message);
      if (cached) return cached;
      throw err;
    }
  });

  app.get('/v1/receipts/:receiptId', async (request, reply) => {
    const { receiptId } = parseOrThrow(receiptParams, request.params, 'path');
    return pass(
      reply,
      await forward(
        'billing',
        'GET /v1/receipts/:receiptId',
        true,
        config.DEADLINE_READ_MS,
        invoke(request, 'GET', `/v1/receipts/${receiptId}`),
      ),
    );
  });

  // ── Observabilidad ───────────────────────────────────────────────────────
  registerSseRoute(app, '/v1/stream', kit.events);
  app.get('/v1/edge/upstreams', async () => ({
    retryBudgetTokens: Math.round(fw.budget.available() * 100) / 100,
    admission: admission?.snapshot() ?? null,
    upstreams: fw.snapshot(),
  }));
}
