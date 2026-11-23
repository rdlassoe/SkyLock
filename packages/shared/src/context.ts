import { v7 as uuidv7 } from 'uuid';
import type { Clock } from './clock.js';
import { problems } from './problem.js';
import { formatTraceparent, type TraceContext } from './trace-context.js';

/** Contexto de correlación de una petición (§5.1) + presupuesto de tiempo (§5.5). */
export interface RequestContext {
  requestId: string;
  correlationId: string;
  trace: TraceContext;
  /** Instante (reloj monotónico, ms) en que vence el presupuesto; null = sin deadline. */
  deadlineAt: number | null;
  userId: string | null;
}

export const HEADER = {
  requestId: 'x-request-id',
  correlationId: 'x-correlation-id',
  traceparent: 'traceparent',
  deadline: 'x-deadline-ms',
  userId: 'x-user-id',
  idempotencyKey: 'idempotency-key',
  idempotentReplay: 'idempotent-replay',
  chaosToken: 'x-chaos-token',
  adminToken: 'x-admin-token',
} as const;

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Acepta un id entrante solo si es "seguro" (evita inyección en logs); si no, genera UUID v7. */
export function sanitizeId(value: string | string[] | undefined): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  return v !== undefined && SAFE_ID_RE.test(v) ? v : null;
}

export function newRequestId(): string {
  return uuidv7();
}

/**
 * Interpreta `X-Deadline-Ms` (presupuesto restante). Devuelve el instante monotónico de vencimiento.
 * Un valor ≤ 0 significa que el llamador ya no puede esperar: se responde 504 sin hacer trabajo.
 */
export function parseDeadline(header: string | string[] | undefined, clock: Clock): number | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined || raw === '') return null;
  const ms = Number(raw);
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) throw problems.deadlineExceeded();
  return clock.monotonicMs() + ms;
}

export function remainingMs(ctx: Pick<RequestContext, 'deadlineAt'>, clock: Clock): number | null {
  return ctx.deadlineAt === null ? null : Math.floor(ctx.deadlineAt - clock.monotonicMs());
}

/** Headers que todo cliente interno debe propagar al siguiente salto. */
export function outgoingHeaders(ctx: RequestContext, clock: Clock): Record<string, string> {
  const headers: Record<string, string> = {
    [HEADER.requestId]: ctx.requestId,
    [HEADER.correlationId]: ctx.correlationId,
    [HEADER.traceparent]: formatTraceparent(ctx.trace.traceId, ctx.trace.spanId, ctx.trace.sampled),
  };
  const rem = remainingMs(ctx, clock);
  if (rem !== null) headers[HEADER.deadline] = String(Math.max(0, rem));
  if (ctx.userId) headers[HEADER.userId] = ctx.userId;
  return headers;
}
