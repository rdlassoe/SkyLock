import { HEADER, ProblemError, isRetryableError, type HttpRequest, type ServiceKit } from '@skylock/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { EdgeConfig } from './config.js';
import type { EdgeMetrics } from './metrics.js';

const FORWARDED_METHODS = new Set<HttpRequest['method']>(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);

function asMethod(m: string): HttpRequest['method'] {
  const up = m.toUpperCase() as HttpRequest['method'];
  if (!FORWARDED_METHODS.has(up))
    throw new ProblemError({ status: 405, code: 'VALIDATION_ERROR', detail: `Method ${m} not allowed` });
  return up;
}

/**
 * Reenvío transparente al chaos-autoscaler (§6.1: `/v1/chaos/*`, y `/v1/topology` para el panel).
 * Sin reintentos: lanzar un experimento dos veces no es idempotente. El token de caos se
 * reenvía sin inspeccionarlo; lo valida el orquestador.
 */
export function registerChaosProxy(kit: ServiceKit, config: EdgeConfig, metrics: EdgeMetrics): void {
  const forward = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const path = request.url;
    const headers: Record<string, string> = {};
    const token = request.headers[HEADER.chaosToken];
    if (typeof token === 'string') headers[HEADER.chaosToken] = token;
    try {
      const res = await kit.http.request({
        method: asMethod(request.method),
        url: `${config.UPSTREAM_CHAOS}${path}`,
        ctx: request.ctx,
        headers,
        timeoutMs: config.CHAOS_PROXY_TIMEOUT_MS,
        ...(request.body !== undefined ? { body: request.body } : {}),
      });
      metrics.upstreamRequests.inc({ upstream: 'chaos-autoscaler', outcome: String(res.status) });
      const contentType = res.headers['content-type'];
      if (typeof contentType === 'string') void reply.type(contentType);
      return reply.status(res.status).send(res.body);
    } catch (err) {
      if (err instanceof ProblemError) throw err;
      metrics.upstreamRequests.inc({ upstream: 'chaos-autoscaler', outcome: 'transport_error' });
      throw new ProblemError({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        detail: `chaos-autoscaler unreachable: ${(err as Error).message}`,
        retryable: isRetryableError(err),
        retryAfterMs: 1000,
      });
    }
  };

  kit.app.all('/v1/chaos/*', forward);
  kit.app.get('/v1/topology', forward);
}
