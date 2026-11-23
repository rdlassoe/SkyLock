import type { Clock } from './clock.js';
import { ProblemError } from './problem.js';
import type { Rng } from './rng.js';

export interface BackoffPolicy {
  baseMs: number;
  capMs: number;
  /** Intentos totales, incluido el primero. */
  maxAttempts: number;
}

/**
 * Exponential backoff con *Full Jitter* (RF-EDGE-02):
 *   delay = rand(0, min(cap, base · 2^retryIndex))
 * `retryIndex` empieza en 0 para el primer reintento. Full jitter (y no "equal jitter")
 * porque es el que mejor desincroniza a muchos clientes que fallaron a la vez.
 */
export function fullJitterDelay(retryIndex: number, policy: Pick<BackoffPolicy, 'baseMs' | 'capMs'>, rng: Rng): number {
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** retryIndex);
  return Math.floor(rng.next() * ceiling);
}

/** RF-EDGE-06: reparte el presupuesto restante entre los intentos que quedan. */
export function perAttemptTimeout(remainingMs: number, attemptsLeft: number, maxPerAttemptMs: number): number {
  if (attemptsLeft <= 0 || remainingMs <= 0) return 0;
  return Math.max(0, Math.min(maxPerAttemptMs, Math.floor(remainingMs / attemptsLeft)));
}

export const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

export const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

/** Errores de transporte (sin respuesta HTTP) que vale la pena reintentar. */
export function isRetryableError(err: unknown): boolean {
  if (err instanceof ProblemError) return err.retryable && err.code !== 'DEADLINE_EXCEEDED';
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; name?: unknown; cause?: unknown };
  if (typeof e.code === 'string' && RETRYABLE_ERROR_CODES.has(e.code)) return true;
  // AbortSignal.timeout() → TimeoutError: el intento expiró, pero puede quedar presupuesto.
  if (e.name === 'TimeoutError') return true;
  if (e.cause !== undefined && e.cause !== err) return isRetryableError(e.cause);
  return false;
}

export interface RetryOptions {
  policy: BackoffPolicy;
  rng: Rng;
  clock: Clock;
  shouldRetry: (err: unknown, attempt: number) => boolean;
  /** Instante monotónico límite: no se programa un reintento que despertaría después. */
  deadlineAt?: number | null;
  /** Permite vetar el reintento (p. ej. retry budget agotado). */
  acquireRetryPermit?: () => boolean;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  signal?: AbortSignal;
}

export async function retry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const isLast = attempt >= opts.policy.maxAttempts - 1;
      if (isLast || !opts.shouldRetry(err, attempt)) throw err;
      const delayMs = fullJitterDelay(attempt, opts.policy, opts.rng);
      if (opts.deadlineAt != null && opts.clock.monotonicMs() + delayMs >= opts.deadlineAt) throw err;
      if (opts.acquireRetryPermit && !opts.acquireRetryPermit()) throw err;
      opts.onRetry?.({ attempt: attempt + 1, delayMs, error: err });
      await opts.clock.sleep(delayMs, opts.signal);
    }
  }
}
