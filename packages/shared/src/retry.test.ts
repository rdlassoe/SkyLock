import { describe, expect, it } from 'vitest';
import { FakeClock } from './clock.js';
import { ProblemError } from './problem.js';
import { fullJitterDelay, isRetryableError, perAttemptTimeout, retry } from './retry.js';
import { seededRng, type Rng } from './rng.js';

const policy = { baseMs: 100, capMs: 2000, maxAttempts: 3 };
const fixed = (v: number): Rng => ({ next: () => v });

describe('fullJitterDelay', () => {
  it('respeta el techo base·2^n', () => {
    expect(fullJitterDelay(0, policy, fixed(0.999999))).toBe(99);
    expect(fullJitterDelay(1, policy, fixed(0.999999))).toBe(199);
    expect(fullJitterDelay(3, policy, fixed(0.999999))).toBe(799);
  });

  it('nunca supera el cap', () => {
    expect(fullJitterDelay(10, policy, fixed(0.999999))).toBe(1999);
  });

  it('puede ser 0 (full jitter, no equal jitter)', () => {
    expect(fullJitterDelay(2, policy, fixed(0))).toBe(0);
  });

  it('se distribuye en todo el rango [0, techo)', () => {
    const rng = seededRng(42);
    const samples = Array.from({ length: 5000 }, () => fullJitterDelay(2, policy, rng));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThan(400);
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    expect(mean).toBeGreaterThan(180);
    expect(mean).toBeLessThan(220);
  });
});

describe('perAttemptTimeout', () => {
  it('reparte el presupuesto entre los intentos restantes', () => {
    expect(perAttemptTimeout(3000, 3, 5000)).toBe(1000);
    expect(perAttemptTimeout(3000, 3, 800)).toBe(800);
    expect(perAttemptTimeout(0, 3, 800)).toBe(0);
    expect(perAttemptTimeout(100, 0, 800)).toBe(0);
  });
});

describe('isRetryableError', () => {
  it('reconoce errores de transporte y timeouts', () => {
    expect(isRetryableError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(true);
    expect(isRetryableError(new Error('wrapped', { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true);
    expect(isRetryableError(new Error('bug'))).toBe(false);
  });

  it('respeta el flag retryable de ProblemError y nunca reintenta un deadline agotado', () => {
    expect(isRetryableError(new ProblemError({ status: 503, code: 'DEPENDENCY_UNAVAILABLE' }))).toBe(true);
    expect(isRetryableError(new ProblemError({ status: 409, code: 'SEAT_TAKEN' }))).toBe(false);
    expect(isRetryableError(new ProblemError({ status: 504, code: 'DEADLINE_EXCEEDED' }))).toBe(false);
  });
});

describe('retry', () => {
  it('reintenta hasta maxAttempts con los delays calculados', async () => {
    const clock = new FakeClock();
    const delays: number[] = [];
    let calls = 0;
    const p = retry(
      async () => {
        calls++;
        throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
      },
      {
        policy,
        rng: fixed(0.5),
        clock,
        shouldRetry: isRetryableError,
        onRetry: ({ delayMs }) => delays.push(delayMs),
      },
    );
    const settled = p.catch((e: unknown) => e);
    await clock.advance(10_000);
    const err = await settled;
    expect(calls).toBe(3);
    expect(delays).toEqual([50, 100]);
    expect((err as Error).message).toBe('boom');
  });

  it('devuelve en cuanto un intento tiene éxito', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const p = retry(
      async (attempt) => {
        calls++;
        if (attempt === 0) throw Object.assign(new Error('x'), { code: 'ECONNRESET' });
        return 'ok';
      },
      { policy, rng: fixed(0.5), clock, shouldRetry: isRetryableError },
    );
    await clock.advance(1000);
    await expect(p).resolves.toBe('ok');
    expect(calls).toBe(2);
  });

  it('no reintenta errores no reintentables', async () => {
    const clock = new FakeClock();
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw new ProblemError({ status: 409, code: 'SEAT_TAKEN' });
        },
        { policy, rng: fixed(0.5), clock, shouldRetry: isRetryableError },
      ),
    ).rejects.toBeInstanceOf(ProblemError);
    expect(calls).toBe(1);
  });

  it('no programa un reintento que despertaría después del deadline', async () => {
    const clock = new FakeClock();
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw Object.assign(new Error('x'), { code: 'ECONNRESET' });
        },
        { policy, rng: fixed(0.9), clock, shouldRetry: isRetryableError, deadlineAt: clock.monotonicMs() + 50 },
      ),
    ).rejects.toThrow('x');
    expect(calls).toBe(1);
  });

  it('respeta el veto del retry budget', async () => {
    const clock = new FakeClock();
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw Object.assign(new Error('x'), { code: 'ECONNRESET' });
        },
        { policy, rng: fixed(0.5), clock, shouldRetry: isRetryableError, acquireRetryPermit: () => false },
      ),
    ).rejects.toThrow('x');
    expect(calls).toBe(1);
  });
});
