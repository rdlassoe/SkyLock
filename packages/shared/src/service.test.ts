import { afterEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { FakeClock } from './clock.js';
import { ProblemError } from './problem.js';
import { seededRng } from './rng.js';
import { createService, type ServiceKit } from './service.js';

const config = {
  SERVICE_NAME: 'test-svc',
  NODE_ID: '2',
  PORT: 0,
  NODE_ENV: 'test' as const,
  LOG_LEVEL: 'silent' as const,
  CHAOS_TOKEN: 'chaos-token',
  ADMIN_TOKEN: 'admin-token',
  FAULT_INJECTION_ENABLED: true,
  BUILD_SHA: 'abc123',
  SHUTDOWN_TIMEOUT_MS: 1000,
};

let kit: ServiceKit;

function build(): ServiceKit {
  kit = createService({
    config,
    version: '0.1.0',
    role: () => 'FOLLOWER',
    leaderId: () => '3',
    clock: new FakeClock(),
    rng: seededRng(1),
    logger: pino({ level: 'silent' }),
    installSignalHandlers: false,
  });
  kit.app.post('/v1/things', async () => {
    throw new ProblemError({ status: 409, code: 'SEAT_TAKEN', detail: 'taken' });
  });
  kit.app.get('/v1/ok', async (req) => ({ traceId: req.ctx.trace.traceId, correlationId: req.ctx.correlationId }));
  return kit;
}

afterEach(async () => {
  await kit.app.close();
});

describe('createService (contratos transversales §5)', () => {
  it('health: live 200, startup 503 hasta markStarted, ready refleja el ciclo de vida', async () => {
    const k = build();
    expect((await k.app.inject({ url: '/health/live' })).statusCode).toBe(200);
    expect((await k.app.inject({ url: '/health/startup' })).statusCode).toBe(503);
    k.health.markStarted();
    expect((await k.app.inject({ url: '/health/startup' })).statusCode).toBe(200);
    k.health.addReadyCheck('db', async () => ({ ok: false, detail: 'down' }));
    const ready = await k.app.inject({ url: '/health/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ status: 'fail', checks: { db: { ok: false, detail: 'down' } } });
  });

  it('/v1/meta expone identidad y rol, y toda respuesta lleva X-Request-Id', async () => {
    const k = build();
    const res = await k.app.inject({ url: '/v1/meta', headers: { 'x-request-id': 'req-abc' } });
    expect(res.headers['x-request-id']).toBe('req-abc');
    expect(res.json()).toMatchObject({
      service: 'test-svc',
      version: '0.1.0',
      nodeId: '2',
      role: 'FOLLOWER',
      leaderId: '3',
      buildSha: 'abc123',
    });
    const generated = await k.app.inject({ url: '/v1/meta' });
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('continúa el traceparent entrante y usa el request-id como correlación por defecto', async () => {
    const k = build();
    const res = await k.app.inject({
      url: '/v1/ok',
      headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-request-id': 'r-1' },
    });
    expect(res.json()).toEqual({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', correlationId: 'r-1' });
  });

  it('errores en application/problem+json; 404 uniforme', async () => {
    const k = build();
    const conflict = await k.app.inject({ method: 'POST', url: '/v1/things', payload: {} });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(conflict.json()).toMatchObject({ code: 'SEAT_TAKEN', instance: '/v1/things', retryable: false });
    const nf = await k.app.inject({ url: '/nope' });
    expect(nf.statusCode).toBe(404);
    expect(nf.json()).toMatchObject({ code: 'NOT_FOUND', type: 'https://skylock/errors/not-found' });
  });

  it('X-Deadline-Ms ≤ 0 ⇒ 504 sin ejecutar el handler', async () => {
    const k = build();
    const res = await k.app.inject({ method: 'POST', url: '/v1/things', headers: { 'x-deadline-ms': '0' } });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ code: 'DEADLINE_EXCEEDED' });
  });

  it('fault injection exige token y produce el error configurado', async () => {
    const k = build();
    const denied = await k.app.inject({ method: 'POST', url: '/internal/faults', payload: {} });
    expect(denied.statusCode).toBe(401);
    const bad = await k.app.inject({
      method: 'POST',
      url: '/internal/faults',
      headers: { 'x-chaos-token': 'chaos-token' },
      payload: { mode: 'error', ratio: 2, ttlMs: 5000 },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    const ok = await k.app.inject({
      method: 'POST',
      url: '/internal/faults',
      headers: { 'x-chaos-token': 'chaos-token' },
      payload: { mode: 'error', ratio: 1, status: 503, routes: ['/v1/ok'], ttlMs: 5000 },
    });
    expect(ok.statusCode).toBe(201);
    const hit = await k.app.inject({ url: '/v1/ok' });
    expect(hit.statusCode).toBe(503);
    expect(hit.json()).toMatchObject({ code: 'INJECTED_FAULT', retryable: true });
    expect((await k.app.inject({ url: '/health/live' })).statusCode).toBe(200);
    const cleared = await k.app.inject({
      method: 'DELETE',
      url: '/internal/faults',
      headers: { 'x-chaos-token': 'chaos-token' },
    });
    expect(cleared.statusCode).toBe(204);
    expect((await k.app.inject({ url: '/v1/ok' })).statusCode).toBe(200);
  });

  it('/metrics expone las métricas mínimas', async () => {
    const k = build();
    await k.app.inject({ url: '/v1/ok' });
    await k.app.inject({ method: 'POST', url: '/v1/things' });
    const body = (await k.app.inject({ url: '/metrics' })).body;
    expect(body).toContain('http_requests_total{method="GET",route="/v1/ok",status="200"');
    expect(body).toContain('http_request_duration_seconds_bucket');
    expect(body).toContain('errors_total{code="SEAT_TAKEN"');
    expect(body).toContain('# TYPE retries_total counter');
    expect(body).toContain('# TYPE circuit_state gauge');
  });
});

describe('cierre con streams SSE abiertos (hallazgo F9)', () => {
  it('app.close() no espera a los SSE: los cierra y el cliente ve fin de stream', async () => {
    const k = build();
    await k.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = k.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/internal/stream`);
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read(); // "retry: 2000"
    const t0 = Date.now();
    const closed = await Promise.race([
      k.app.close().then(() => 'closed'),
      new Promise((r) => setTimeout(() => r('hung'), 2000)),
    ]);
    expect(closed).toBe('closed');
    expect(Date.now() - t0).toBeLessThan(1000);
    const end = await reader.read().catch(() => ({ done: true }));
    expect(end.done).toBe(true);
  });
});
