import type { IncomingMessage } from 'node:http';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { ZodError } from 'zod';
import { systemClock, type Clock } from './clock.js';
import type { BaseConfig } from './config.js';
import { HEADER, newRequestId, parseDeadline, sanitizeId, type RequestContext } from './context.js';
import { EventBus, registerSseRoute } from './events.js';
import { FaultInjector, faultSpecSchema } from './faults.js';
import { HealthRegistry } from './health.js';
import { HttpClient } from './http-client.js';
import { createLogger, type Logger } from './logger.js';
import { createMetrics, type ServiceMetrics } from './metrics.js';
import { ProblemError, parseOrThrow, problems, zodToFieldErrors } from './problem.js';
import { mathRng, type Rng } from './rng.js';
import { requireChaosToken } from './security.js';
import { continueTrace, type TraceContext } from './trace-context.js';

declare module 'fastify' {
  interface FastifyRequest {
    ctx: RequestContext;
    startedAtMono: number;
  }
}

export interface ServiceOptions {
  config: BaseConfig;
  version: string;
  /** Rol actual del nodo para /v1/meta (dinámico: cambia con elecciones o failovers). */
  role: () => string;
  leaderId?: () => string | null;
  clock?: Clock;
  rng?: Rng;
  logger?: Logger;
  /** false en tests: no instala handlers de SIGTERM/SIGINT. */
  installSignalHandlers?: boolean;
  /** Timeout por defecto del cliente HTTP interno. */
  httpTimeoutMs?: number;
}

export interface ServiceKit {
  app: FastifyInstance;
  config: BaseConfig;
  logger: Logger;
  clock: Clock;
  rng: Rng;
  metrics: ServiceMetrics;
  health: HealthRegistry;
  events: EventBus;
  faults: FaultInjector;
  http: HttpClient;
  /** Registra una tarea de cierre (se ejecutan en orden inverso tras drenar las peticiones). */
  onShutdown(fn: () => Promise<void> | void): void;
  listen(): Promise<string>;
  shutdown(reason: string): Promise<void>;
}

const traceByRawRequest = new WeakMap<IncomingMessage, TraceContext>();

function headerString(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Arma un servicio Fastify que cumple todos los contratos transversales (§5):
 * correlación + traceparent, deadline, problem+json, métricas HTTP, health, meta,
 * SSE de eventos de dominio, fault injection y graceful shutdown.
 */
export function createService(opts: ServiceOptions): ServiceKit {
  const { config } = opts;
  const clock = opts.clock ?? systemClock;
  const rng = opts.rng ?? mathRng;
  const logger =
    opts.logger ?? createLogger({ service: config.SERVICE_NAME, nodeId: config.NODE_ID, level: config.LOG_LEVEL });
  const metrics = createMetrics(config.SERVICE_NAME, config.NODE_ID, config.NODE_ENV !== 'test');
  const health = new HealthRegistry(clock);
  const events = new EventBus(config.SERVICE_NAME, config.NODE_ID, clock);
  const faults = new FaultInjector(clock, rng);
  const http = new HttpClient(clock, opts.httpTimeoutMs ?? 2000);
  const startedWall = clock.now();
  const startedMono = clock.monotonicMs();
  const shutdownHooks: (() => Promise<void> | void)[] = [];

  const app: FastifyInstance = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    disableRequestLogging: true,
    bodyLimit: 256 * 1024,
    requestIdLogLabel: 'requestId',
    genReqId: (req) => sanitizeId(req.headers[HEADER.requestId]) ?? newRequestId(),
  });
  // El traceId se calcula al crear el logger hijo para que TODA línea de la petición lo lleve.
  // (Fastify 5.1 ignora `childLoggerFactory` en las opciones del constructor: hay que usar el setter.)
  app.setChildLoggerFactory((parent, bindings, childOpts, rawReq) => {
    const trace = continueTrace(headerString(rawReq.headers[HEADER.traceparent]));
    traceByRawRequest.set(rawReq, trace);
    return parent.child({ ...bindings, traceId: trace.traceId, spanId: trace.spanId }, childOpts);
  });

  app.decorateRequest('ctx', null as unknown as RequestContext);
  app.decorateRequest('startedAtMono', 0);

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    request.startedAtMono = clock.monotonicMs();
    reply.header('x-request-id', request.id);
    const trace = traceByRawRequest.get(request.raw) ?? continueTrace(undefined);
    request.ctx = {
      requestId: request.id,
      correlationId: sanitizeId(request.headers[HEADER.correlationId]) ?? request.id,
      trace,
      deadlineAt: null,
      userId: sanitizeId(request.headers[HEADER.userId]),
    };
    // Lanza 504 si el presupuesto entrante ya está agotado (§5.5).
    request.ctx.deadlineAt = parseDeadline(request.headers[HEADER.deadline], clock);
  });

  if (config.FAULT_INJECTION_ENABLED) {
    app.addHook('preHandler', async (request: FastifyRequest) => {
      const decision = faults.decide(request.url.split('?')[0] ?? request.url);
      if (!decision) return;
      if (decision.action === 'error') {
        throw new ProblemError({
          status: decision.status,
          code: 'INJECTED_FAULT',
          detail: `Injected fault ${decision.faultId}`,
          retryable: true,
        });
      }
      await clock.sleep(decision.ms);
    });
  }

  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    const labels = { method: request.method, route, status: String(reply.statusCode) };
    const seconds = (clock.monotonicMs() - request.startedAtMono) / 1000;
    metrics.httpRequestsTotal.inc(labels);
    metrics.httpRequestDuration.observe(labels, seconds);
    const level = reply.statusCode >= 500 ? 'warn' : 'debug';
    request.log[level](
      { method: request.method, route, status: reply.statusCode, ms: Math.round(seconds * 1000) },
      'request',
    );
  });

  app.setErrorHandler((err: FastifyError | Error, request: FastifyRequest, reply: FastifyReply) => {
    let problem: ProblemError;
    if (err instanceof ProblemError) {
      problem = err;
    } else if (err instanceof ZodError) {
      problem = new ProblemError({ status: 400, code: 'VALIDATION_ERROR', errors: zodToFieldErrors(err) });
    } else {
      const fe = err as FastifyError;
      if (fe.validation) {
        problem = new ProblemError({ status: 400, code: 'VALIDATION_ERROR', detail: fe.message });
      } else if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) {
        problem = new ProblemError({
          status: fe.statusCode,
          code: fe.statusCode === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR',
          detail: fe.message,
        });
      } else {
        request.log.error({ err }, 'unhandled error');
        problem = problems.internal();
      }
    }
    metrics.errorsTotal.inc({ code: problem.code });
    if (problem.retryAfterMs !== null) reply.header('retry-after', String(Math.ceil(problem.retryAfterMs / 1000)));
    const instance = request.url.split('?')[0] ?? request.url;
    void reply.status(problem.status).type('application/problem+json').send(problem.toBody(instance, request.id));
  });

  app.setNotFoundHandler((request: FastifyRequest) => {
    throw problems.notFound(`No route for ${request.method} ${request.url.split('?')[0] ?? ''}`);
  });

  // ── Salud, métricas y meta (§5.4) ──────────────────────────────────────────
  app.get('/health/live', async () => ({ status: 'ok', checks: { process: { ok: true, latencyMs: 0 } } }));
  app.get('/health/startup', async (_req, reply) => {
    const report = health.startup();
    return reply.status(report.status === 'ok' ? 200 : 503).send(report);
  });
  app.get('/health/ready', async (_req, reply) => {
    const report = await health.ready();
    return reply.status(report.status === 'ok' ? 200 : 503).send(report);
  });
  app.get('/metrics', async (_req, reply) => {
    const body = await metrics.registry.metrics();
    return reply.type(metrics.registry.contentType).send(body);
  });
  app.get('/v1/meta', async () => ({
    service: config.SERVICE_NAME,
    version: opts.version,
    nodeId: config.NODE_ID,
    role: opts.role(),
    leaderId: opts.leaderId ? opts.leaderId() : null,
    uptimeMs: Math.round(clock.monotonicMs() - startedMono),
    startedAt: startedWall,
    buildSha: config.BUILD_SHA,
  }));

  registerSseRoute(app, '/internal/stream', events);

  // ── Fault injection (ADR-0007 §3) ──────────────────────────────────────────
  app.post('/internal/faults', async (request, reply) => {
    if (!config.FAULT_INJECTION_ENABLED) throw problems.notFound('Fault injection disabled');
    requireChaosToken(request.headers, config.CHAOS_TOKEN);
    const spec = parseOrThrow(faultSpecSchema, request.body);
    const fault = faults.add(spec);
    request.log.warn({ fault }, 'fault injected');
    return reply.status(201).send(fault);
  });
  app.get('/internal/faults', async (request) => {
    requireChaosToken(request.headers, config.CHAOS_TOKEN);
    return faults.active();
  });
  app.delete('/internal/faults', async (request, reply) => {
    requireChaosToken(request.headers, config.CHAOS_TOKEN);
    const cleared = faults.clear();
    request.log.warn({ cleared }, 'faults cleared');
    return reply.status(204).send();
  });

  let shuttingDown: Promise<void> | null = null;
  const shutdown = (reason: string): Promise<void> => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      logger.info({ reason }, 'graceful shutdown started');
      health.markStopping();
      events.publish('service_stopping', { reason });
      const drain = app.close();
      const timeout = clock.sleep(config.SHUTDOWN_TIMEOUT_MS).then(() => 'timeout' as const);
      const outcome = await Promise.race([drain.then(() => 'drained' as const), timeout]);
      if (outcome === 'timeout')
        logger.warn({ ms: config.SHUTDOWN_TIMEOUT_MS }, 'in-flight requests did not finish in time');
      for (const hook of [...shutdownHooks].reverse()) {
        try {
          await hook();
        } catch (err) {
          logger.error({ err }, 'shutdown hook failed');
        }
      }
      await http.close();
      logger.info('shutdown complete');
    })();
    return shuttingDown;
  };

  if (opts.installSignalHandlers ?? config.NODE_ENV !== 'test') {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      process.once(sig, () => {
        void shutdown(sig).then(
          () => process.exit(0),
          (err: unknown) => {
            logger.fatal({ err }, 'shutdown failed');
            process.exit(1);
          },
        );
      });
    }
    process.on('unhandledRejection', (err) => {
      logger.fatal({ err }, 'unhandled rejection');
      process.exit(1);
    });
  }

  return {
    app,
    config,
    logger,
    clock,
    rng,
    metrics,
    health,
    events,
    faults,
    http,
    onShutdown: (fn) => {
      shutdownHooks.push(fn);
    },
    listen: async () => {
      const address = await app.listen({ host: '0.0.0.0', port: config.PORT });
      health.markStarted();
      events.publish('service_started', { address, version: opts.version });
      logger.info({ address, version: opts.version }, 'service started');
      return address;
    },
    shutdown,
  };
}

/** Punto de entrada común: errores de arranque (config inválida, BD caída) terminan con exit 1. */
export function runMain(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    process.stderr.write(
      `${JSON.stringify({ level: 'fatal', ts: new Date().toISOString(), msg: 'startup failed', err: err instanceof Error ? err.message : String(err) })}\n`,
    );
    process.exit(1);
  });
}
