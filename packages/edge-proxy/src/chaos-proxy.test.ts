import Fastify, { type FastifyInstance } from 'fastify';
import type { ServiceKit } from '@skylock/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildEdge } from './app.js';
import { loadEdgeConfig } from './config.js';

let upstream: FastifyInstance;
let upstreamUrl: string;
let edge: ServiceKit;
const seen: { url: string; token: unknown; requestId: unknown; traceparent: unknown; body: unknown }[] = [];

function edgeEnv(chaosUrl: string): NodeJS.ProcessEnv {
  return {
    SERVICE_NAME: 'edge-proxy',
    NODE_ID: '1',
    PORT: '8080',
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    CHAOS_TOKEN: 'chaos-token',
    ADMIN_TOKEN: 'admin-token',
    JWT_SECRET: 'x'.repeat(32),
    UPSTREAM_BOOKING: chaosUrl,
    UPSTREAM_SEATLOCK: `1=${chaosUrl}`,
    UPSTREAM_PRICING: `1=${chaosUrl}`,
    UPSTREAM_BILLING: chaosUrl,
    UPSTREAM_BILLING_NODES: `1=${chaosUrl}`,
    UPSTREAM_CHAOS: chaosUrl,
    STREAM_SOURCES: chaosUrl,
  };
}

beforeAll(async () => {
  upstream = Fastify();
  upstream.all('/*', async (req, reply) => {
    seen.push({
      url: req.url,
      token: req.headers['x-chaos-token'],
      requestId: req.headers['x-request-id'],
      traceparent: req.headers.traceparent,
      body: req.body,
    });
    if (req.url.startsWith('/v1/chaos/run')) return reply.status(202).send({ experimentId: 'e1', timelineUrl: '/x' });
    if (req.url === '/health/live') return { status: 'ok' };
    return { ts: 1, containers: [] };
  });
  upstreamUrl = await upstream.listen({ host: '127.0.0.1', port: 0 });
  edge = buildEdge(loadEdgeConfig(edgeEnv(upstreamUrl)));
});

afterAll(async () => {
  await edge.app.close();
  await upstream.close();
});

describe('edge-proxy: reenvío al chaos-autoscaler (F1)', () => {
  it('reenvía método, ruta, query, cuerpo, token y correlación', async () => {
    const res = await edge.app.inject({
      method: 'POST',
      url: '/v1/chaos/run?dry=1',
      headers: {
        'x-chaos-token': 'secret-for-chaos',
        'x-request-id': 'req-123',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
      payload: { scenario: 'CH-01' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ experimentId: 'e1', timelineUrl: '/x' });
    const call = seen.find((s) => s.url === '/v1/chaos/run?dry=1');
    expect(call).toMatchObject({ token: 'secret-for-chaos', requestId: 'req-123', body: { scenario: 'CH-01' } });
    expect(String(call?.traceparent)).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  it('expone /v1/topology del orquestador', async () => {
    const res = await edge.app.inject({ url: '/v1/topology' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ts: 1, containers: [] });
  });

  it('orquestador inalcanzable ⇒ 503 problem+json reintentable', async () => {
    const down = buildEdge(loadEdgeConfig(edgeEnv('http://127.0.0.1:1')));
    const res = await down.app.inject({ url: '/v1/topology' });
    await down.app.close();
    expect(res.statusCode).toBe(503);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
    expect(res.json()).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', retryable: true });
  });

  it('readiness depende de que booking responda', async () => {
    edge.health.markStarted();
    expect((await edge.app.inject({ url: '/health/ready' })).statusCode).toBe(200);
  });
});
