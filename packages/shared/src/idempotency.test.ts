import { describe, expect, it } from 'vitest';
import { MemoryIdempotencyStore, canonicalJson, requestHash, runIdempotent } from './idempotency.js';
import { ProblemError } from './problem.js';

describe('canonicalJson / requestHash', () => {
  it('es independiente del orden de claves', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } })).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
    expect(requestHash('post', '/v1/x', { a: 1, b: 2 })).toBe(requestHash('POST', '/v1/x', { b: 2, a: 1 }));
  });

  it('distingue cuerpos, rutas y métodos distintos', () => {
    const h = requestHash('POST', '/v1/x', { a: 1 });
    expect(requestHash('POST', '/v1/x', { a: 2 })).not.toBe(h);
    expect(requestHash('POST', '/v1/y', { a: 1 })).not.toBe(h);
    expect(requestHash('PUT', '/v1/x', { a: 1 })).not.toBe(h);
  });

  it('omite undefined y conserva el orden de arrays', () => {
    expect(canonicalJson({ a: undefined, b: [3, 1] })).toBe('{"b":[3,1]}');
  });
});

describe('runIdempotent', () => {
  const req = (key: string, hash: string) => ({ key, hash, nowMs: 1000, ttlMs: 60_000 });

  it('ejecuta una sola vez y reproduce la respuesta original', async () => {
    const store = new MemoryIdempotencyStore();
    let executions = 0;
    const exec = async () => {
      executions++;
      return { status: 201, body: { id: 'tx-1' } };
    };
    const first = await runIdempotent(store, req('k1', 'h1'), exec);
    const second = await runIdempotent(store, req('k1', 'h1'), exec);
    expect(executions).toBe(1);
    expect(first).toEqual({ status: 201, body: { id: 'tx-1' }, replay: false });
    expect(second).toEqual({ status: 201, body: { id: 'tx-1' }, replay: true });
  });

  it('misma key con distinto cuerpo ⇒ 409 IDEMPOTENCY_KEY_REUSE', async () => {
    const store = new MemoryIdempotencyStore();
    await runIdempotent(store, req('k2', 'h1'), async () => ({ status: 201, body: {} }));
    await expect(runIdempotent(store, req('k2', 'h2'), async () => ({ status: 201, body: {} }))).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSE',
    });
  });

  it('petición concurrente con la misma key ⇒ 409 IDEMPOTENCY_IN_PROGRESS (reintentable)', async () => {
    const store = new MemoryIdempotencyStore();
    let release: () => void = () => undefined;
    const slow = runIdempotent(
      store,
      req('k3', 'h'),
      () => new Promise<{ status: number; body: number }>((r) => (release = () => r({ status: 201, body: 1 }))),
    );
    await expect(runIdempotent(store, req('k3', 'h'), async () => ({ status: 201, body: 2 }))).rejects.toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
      retryable: true,
    });
    release();
    await expect(slow).resolves.toMatchObject({ body: 1 });
  });

  it('recuerda los errores de negocio 4xx', async () => {
    const store = new MemoryIdempotencyStore();
    let executions = 0;
    const exec = async (): Promise<{ status: number; body: unknown }> => {
      executions++;
      throw new ProblemError({ status: 409, code: 'SEAT_TAKEN', detail: 'Seat 14C' });
    };
    await expect(runIdempotent(store, req('k4', 'h'), exec)).rejects.toMatchObject({ code: 'SEAT_TAKEN' });
    await expect(runIdempotent(store, req('k4', 'h'), exec)).rejects.toMatchObject({
      code: 'SEAT_TAKEN',
      detail: 'Seat 14C',
    });
    expect(executions).toBe(1);
  });

  it('libera la key tras un fallo transitorio para permitir el reintento', async () => {
    const store = new MemoryIdempotencyStore();
    let executions = 0;
    const exec = async () => {
      executions++;
      if (executions === 1) throw new ProblemError({ status: 503, code: 'DEPENDENCY_UNAVAILABLE' });
      return { status: 201, body: 'ok' };
    };
    await expect(runIdempotent(store, req('k5', 'h'), exec)).rejects.toMatchObject({ status: 503 });
    await expect(runIdempotent(store, req('k5', 'h'), exec)).resolves.toMatchObject({ body: 'ok', replay: false });
    expect(executions).toBe(2);
  });

  it('una key expirada se puede reutilizar', async () => {
    const store = new MemoryIdempotencyStore();
    await runIdempotent(store, { key: 'k6', hash: 'h1', nowMs: 0, ttlMs: 10 }, async () => ({ status: 201, body: 1 }));
    await expect(
      runIdempotent(store, { key: 'k6', hash: 'h2', nowMs: 100, ttlMs: 10 }, async () => ({ status: 201, body: 2 })),
    ).resolves.toMatchObject({ body: 2, replay: false });
  });
});
