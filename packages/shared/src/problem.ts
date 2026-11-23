import type { ZodError, ZodType, ZodTypeDef } from 'zod';

/** Códigos estables de negocio (sincronizados con docs/openapi/common.yaml#/components/schemas/Problem). */
export const PROBLEM_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'SEAT_TAKEN',
  'SEATS_UNAVAILABLE',
  'IDEMPOTENCY_KEY_REUSE',
  'IDEMPOTENCY_IN_PROGRESS',
  'STALE_FENCING_TOKEN',
  'STALE_TERM',
  'STALE_EPOCH',
  'NOT_PRIMARY',
  'NOT_LEADER',
  'NOT_ENOUGH_REPLICAS',
  'REPLICATION_UNAVAILABLE',
  'HOLD_EXPIRED',
  'UNKNOWN_TX',
  'RATE_LIMITED',
  'BACKPRESSURE',
  'RETRY_BUDGET_EXHAUSTED',
  'CIRCUIT_OPEN',
  'DEADLINE_EXCEEDED',
  'DEPENDENCY_UNAVAILABLE',
  'CHAOS_BUSY',
  'CHAOS_FORBIDDEN_TARGET',
  'INJECTED_FAULT',
  'INTERNAL',
] as const;

export type ProblemCode = (typeof PROBLEM_CODES)[number];

export interface FieldError {
  path: string;
  message: string;
}

export interface ProblemInit {
  status: number;
  code: ProblemCode;
  title?: string;
  detail?: string;
  retryable?: boolean;
  retryAfterMs?: number | null;
  errors?: FieldError[];
}

export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance: string;
  requestId: string;
  code: ProblemCode;
  retryable: boolean;
  retryAfterMs: number | null;
  errors?: FieldError[];
}

const DEFAULT_TITLES: Record<ProblemCode, string> = {
  VALIDATION_ERROR: 'Invalid request',
  UNAUTHORIZED: 'Unauthorized',
  FORBIDDEN: 'Forbidden',
  NOT_FOUND: 'Not found',
  SEAT_TAKEN: 'Seat already locked',
  SEATS_UNAVAILABLE: 'Seats unavailable',
  IDEMPOTENCY_KEY_REUSE: 'Idempotency key reused with a different request',
  IDEMPOTENCY_IN_PROGRESS: 'Request with this idempotency key is still in progress',
  STALE_FENCING_TOKEN: 'Stale fencing token',
  STALE_TERM: 'Stale term',
  STALE_EPOCH: 'Stale epoch',
  NOT_PRIMARY: 'Node is not primary',
  NOT_LEADER: 'Node is not leader',
  NOT_ENOUGH_REPLICAS: 'Not enough replicas',
  REPLICATION_UNAVAILABLE: 'Replication unavailable',
  HOLD_EXPIRED: 'Authorization hold expired',
  UNKNOWN_TX: 'Unknown transaction',
  RATE_LIMITED: 'Too many requests',
  BACKPRESSURE: 'Server is shedding load',
  RETRY_BUDGET_EXHAUSTED: 'Retry budget exhausted',
  CIRCUIT_OPEN: 'Circuit open',
  DEADLINE_EXCEEDED: 'Deadline exceeded',
  DEPENDENCY_UNAVAILABLE: 'Dependency unavailable',
  CHAOS_BUSY: 'Another destructive experiment is running',
  CHAOS_FORBIDDEN_TARGET: 'Target is not allowed',
  INJECTED_FAULT: 'Injected fault',
  INTERNAL: 'Internal error',
};

export function problemType(code: ProblemCode): string {
  return `https://skylock/errors/${code.toLowerCase().replaceAll('_', '-')}`;
}

/** Error de dominio tipado que el error handler traduce a RFC 9457. */
export class ProblemError extends Error {
  readonly status: number;
  readonly code: ProblemCode;
  readonly title: string;
  readonly detail: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly errors: FieldError[] | undefined;

  constructor(init: ProblemInit) {
    super(init.detail ?? init.title ?? DEFAULT_TITLES[init.code]);
    this.name = 'ProblemError';
    this.status = init.status;
    this.code = init.code;
    this.title = init.title ?? DEFAULT_TITLES[init.code];
    this.detail = init.detail;
    // 5xx y 429 son reintentables por defecto; 4xx de negocio no.
    this.retryable = init.retryable ?? (init.status >= 500 || init.status === 429);
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.errors = init.errors;
  }

  toInit(): ProblemInit {
    return {
      status: this.status,
      code: this.code,
      title: this.title,
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      ...(this.errors ? { errors: this.errors } : {}),
    };
  }

  toBody(instance: string, requestId: string): ProblemBody {
    return {
      type: problemType(this.code),
      title: this.title,
      status: this.status,
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
      instance,
      requestId,
      code: this.code,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      ...(this.errors ? { errors: this.errors } : {}),
    };
  }
}

export function zodToFieldErrors(err: ZodError): FieldError[] {
  return err.issues.map((i) => ({ path: i.path.join('.') || '(root)', message: i.message }));
}

/** Valida entrada con Zod; si falla lanza 400 VALIDATION_ERROR con el detalle por campo. */
export function parseOrThrow<T>(schema: ZodType<T, ZodTypeDef, unknown>, input: unknown, what = 'body'): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new ProblemError({
      status: 400,
      code: 'VALIDATION_ERROR',
      detail: `Invalid ${what}`,
      errors: zodToFieldErrors(r.error),
    });
  }
  return r.data;
}

export const problems = {
  notFound: (detail?: string): ProblemError =>
    new ProblemError({ status: 404, code: 'NOT_FOUND', ...(detail ? { detail } : {}) }),
  unauthorized: (detail?: string): ProblemError =>
    new ProblemError({ status: 401, code: 'UNAUTHORIZED', ...(detail ? { detail } : {}) }),
  deadlineExceeded: (detail = 'Deadline budget exhausted before work started'): ProblemError =>
    new ProblemError({ status: 504, code: 'DEADLINE_EXCEEDED', detail, retryable: false }),
  unavailable: (detail: string, retryAfterMs = 1000): ProblemError =>
    new ProblemError({ status: 503, code: 'DEPENDENCY_UNAVAILABLE', detail, retryable: true, retryAfterMs }),
  internal: (detail = 'Unexpected error'): ProblemError =>
    new ProblemError({ status: 500, code: 'INTERNAL', detail, retryable: true }),
};
