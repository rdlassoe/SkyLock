import type { RequestContext } from '@skylock/shared';

/** Estados de la transacción (ADR-0005 §2). */
export type TxState =
  | 'INIT'
  | 'PREPARING'
  | 'PREPARED'
  | 'COMMITTING'
  | 'COMMITTED'
  | 'ABORTING'
  | 'ABORTED'
  | 'COMPENSATING'
  | 'COMPENSATED'
  | 'UNKNOWN';

export const TERMINAL: ReadonlySet<TxState> = new Set(['COMMITTED', 'ABORTED', 'COMPENSATED']);
export const NON_TERMINAL: TxState[] = [
  'INIT',
  'PREPARING',
  'PREPARED',
  'COMMITTING',
  'ABORTING',
  'COMPENSATING',
  'UNKNOWN',
];

/** Estado de cada participante tal como lo conoce el coordinador. */
export type ParticipantPhase = 'NONE' | 'PREPARED' | 'COMMITTED' | 'ABORTED' | 'COMPENSATED';

export type AbortReason = 'SEATS_UNAVAILABLE' | 'DEPENDENCY_UNAVAILABLE' | 'DEADLINE_EXCEEDED' | 'PRESUMED_ABORT';

export interface TxRecord {
  id: string;
  idempotencyKey: string;
  requestHash: string;
  correlationId: string;
  userId: string | null;
  eventId: string;
  seatIds: string[];
  amountCents: number;
  state: TxState;
  decision: 'COMMIT' | 'ABORT' | null;
  reason: string | null;
  fencingToken: string | null;
  authId: string | null;
  receiptId: string | null;
  seatPhase: ParticipantPhase;
  billingPhase: ParticipantPhase;
  traceId: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface PhaseLog {
  seq?: number;
  phase: 'pricing' | 'prepare' | 'decision' | 'commit' | 'abort' | 'compensate' | 'recovery';
  participant: 'coordinator' | 'seat-lock' | 'billing' | 'pricing';
  startedAt: number;
  durationMs: number | null;
  outcome: 'ok' | 'error' | 'timeout' | 'skipped';
  httpStatus: number | null;
  detail: string | null;
}

export interface TxRepository {
  /** Inserta si no existe (id determinista ⇒ idempotencia). */
  insert(rec: TxRecord): Promise<'created' | 'exists'>;
  get(id: string): Promise<TxRecord | null>;
  update(id: string, patch: Partial<TxRecord>): Promise<TxRecord>;
  log(txId: string, entry: PhaseLog): Promise<void>;
  logs(txId: string): Promise<PhaseLog[]>;
  list(limit: number, state?: TxState): Promise<TxRecord[]>;
  /** Transacciones no terminales sin actividad desde hace `olderThanMs` (las "arrienda" tocando updatedAt). */
  claimStale(olderThanMs: number, now: number, limit: number): Promise<TxRecord[]>;
  countByState(): Promise<Record<string, number>>;
  nonTerminalOlderThan(ms: number, now: number): Promise<number>;
}

// ── Participantes (resultados normalizados; sin detalles HTTP en el dominio) ──

export type Vote =
  | { ok: true; fencingToken?: string; authId?: string }
  | { ok: false; kind: 'rejected' | 'unavailable'; code: string; status: number | null; detail: string };

export type Ack =
  | { ok: true; status: number }
  | { ok: false; permanent: boolean; code: string; status: number | null; detail: string };

export interface SeatStatus {
  state: 'UNKNOWN_TX' | 'LOCKED' | 'SOLD' | 'RELEASED' | 'EXPIRED' | 'COMPENSATED';
  fencingToken: string | null;
}

export interface BillingStatus {
  state: 'UNKNOWN_TX' | 'HELD' | 'CAPTURED' | 'VOIDED' | 'REFUNDED' | 'EXPIRED';
  authId: string | null;
  receiptId: string | null;
}

export interface SeatLockPort {
  lock(
    ctx: RequestContext | undefined,
    req: { txId: string; eventId: string; seatIds: string[]; ttlMs: number },
    timeoutMs: number,
  ): Promise<Vote>;
  confirm(txId: string, token: string, timeoutMs: number): Promise<Ack>;
  renew(txId: string, token: string, ttlMs: number, timeoutMs: number): Promise<Ack>;
  release(txId: string, token: string | null, timeoutMs: number): Promise<Ack>;
  compensate(txId: string, token: string, reason: string, timeoutMs: number): Promise<Ack>;
  status(txId: string, timeoutMs: number): Promise<SeatStatus | null>;
  ready(): boolean;
}

export interface BillingPort {
  authorize(ctx: RequestContext | undefined, txId: string, amountCents: number, timeoutMs: number): Promise<Vote>;
  capture(authId: string, timeoutMs: number): Promise<Ack & { receiptId?: string }>;
  void(authId: string, timeoutMs: number): Promise<Ack>;
  refund(authId: string, reason: string, timeoutMs: number): Promise<Ack>;
  status(txId: string, timeoutMs: number): Promise<BillingStatus | null>;
  ready(): boolean;
}

export interface PricingPort {
  /** Registra demanda y devuelve el total congelado para la reserva; null ⇒ sin precio disponible. */
  quote(
    ctx: RequestContext | undefined,
    txId: string,
    eventId: string,
    seatsPerZone: Record<string, number>,
    timeoutMs: number,
  ): Promise<{ totalCents: number; perZone: Record<string, number> } | null>;
}

export class MemoryTxRepository implements TxRepository {
  readonly rows = new Map<string, TxRecord>();
  readonly phaseLogs = new Map<string, PhaseLog[]>();

  async insert(rec: TxRecord) {
    if (this.rows.has(rec.id)) return 'exists' as const;
    this.rows.set(rec.id, structuredClone(rec));
    return 'created' as const;
  }
  async get(id: string) {
    const r = this.rows.get(id);
    return r ? structuredClone(r) : null;
  }
  async update(id: string, patch: Partial<TxRecord>) {
    const r = this.rows.get(id);
    if (!r) throw new Error(`tx ${id} not found`);
    const next = { ...r, ...structuredClone(patch) };
    this.rows.set(id, next);
    return structuredClone(next);
  }
  async log(txId: string, entry: PhaseLog) {
    const list = this.phaseLogs.get(txId) ?? [];
    list.push({ ...entry, seq: list.length + 1 });
    this.phaseLogs.set(txId, list);
  }
  async logs(txId: string) {
    return structuredClone(this.phaseLogs.get(txId) ?? []);
  }
  async list(limit: number, state?: TxState) {
    return [...this.rows.values()]
      .filter((r) => !state || r.state === state)
      .slice(-limit)
      .reverse();
  }
  async claimStale(olderThanMs: number, now: number, limit: number) {
    const out: TxRecord[] = [];
    for (const r of this.rows.values()) {
      if (out.length >= limit) break;
      if (TERMINAL.has(r.state) || now - r.updatedAt < olderThanMs) continue;
      r.updatedAt = now;
      out.push(structuredClone(r));
    }
    return out;
  }
  async countByState() {
    const out: Record<string, number> = {};
    for (const r of this.rows.values()) out[r.state] = (out[r.state] ?? 0) + 1;
    return out;
  }
  async nonTerminalOlderThan(ms: number, now: number) {
    return [...this.rows.values()].filter((r) => !TERMINAL.has(r.state) && now - r.createdAt > ms).length;
  }
}
