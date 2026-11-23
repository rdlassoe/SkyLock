import type { Migration } from '@skylock/shared';
import type pg from 'pg';
import { NON_TERMINAL, type PhaseLog, type TxRecord, type TxRepository, type TxState } from '../domain/ports.js';

/** Máquina de estados persistida + log de fases (WAL del coordinador, RF-BOOK-02). */
export const BOOKING_TX_MIGRATION: Migration = {
  id: '0002_booking_transactions',
  sql: `
    CREATE TABLE IF NOT EXISTS transactions (
      id              UUID PRIMARY KEY,
      idempotency_key TEXT   NOT NULL UNIQUE,
      request_hash    TEXT   NOT NULL,
      correlation_id  TEXT   NOT NULL,
      user_id         TEXT,
      event_id        TEXT   NOT NULL,
      seat_ids        TEXT[] NOT NULL,
      amount_cents    BIGINT NOT NULL CHECK (amount_cents >= 0),
      state           TEXT   NOT NULL CHECK (state IN ('INIT','PREPARING','PREPARED','COMMITTING','COMMITTED','ABORTING','ABORTED','COMPENSATING','COMPENSATED','UNKNOWN')),
      decision        TEXT   CHECK (decision IN ('COMMIT','ABORT')),
      reason          TEXT,
      fencing_token   TEXT,
      auth_id         TEXT,
      receipt_id      TEXT,
      seat_phase      TEXT   NOT NULL,
      billing_phase   TEXT   NOT NULL,
      trace_id        TEXT,
      attempts        INT    NOT NULL DEFAULT 0,
      created_at      BIGINT NOT NULL,
      updated_at      BIGINT NOT NULL,
      completed_at    BIGINT,
      -- Una decisión de COMMIT nunca puede terminar en ABORTED (solo COMMITTED o COMPENSATED).
      CONSTRAINT commit_never_aborted CHECK (NOT (decision = 'COMMIT' AND state IN ('ABORTING','ABORTED')))
    );
    CREATE INDEX IF NOT EXISTS transactions_pending_idx ON transactions (updated_at)
      WHERE state NOT IN ('COMMITTED','ABORTED','COMPENSATED');
    CREATE INDEX IF NOT EXISTS transactions_event_idx ON transactions (event_id, state);
    CREATE TABLE IF NOT EXISTS tx_log (
      seq         BIGSERIAL PRIMARY KEY,
      tx_id       UUID   NOT NULL REFERENCES transactions(id),
      phase       TEXT   NOT NULL,
      participant TEXT   NOT NULL,
      started_at  BIGINT NOT NULL,
      duration_ms INT,
      outcome     TEXT   NOT NULL,
      http_status INT,
      detail      TEXT
    );
    CREATE INDEX IF NOT EXISTS tx_log_tx_idx ON tx_log (tx_id, seq);
  `,
};

const COLUMNS: Record<keyof TxRecord, string> = {
  id: 'id',
  idempotencyKey: 'idempotency_key',
  requestHash: 'request_hash',
  correlationId: 'correlation_id',
  userId: 'user_id',
  eventId: 'event_id',
  seatIds: 'seat_ids',
  amountCents: 'amount_cents',
  state: 'state',
  decision: 'decision',
  reason: 'reason',
  fencingToken: 'fencing_token',
  authId: 'auth_id',
  receiptId: 'receipt_id',
  seatPhase: 'seat_phase',
  billingPhase: 'billing_phase',
  traceId: 'trace_id',
  attempts: 'attempts',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  completedAt: 'completed_at',
};

type Row = Record<string, unknown>;

function fromRow(r: Row): TxRecord {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    id: String(r.id),
    idempotencyKey: String(r.idempotency_key),
    requestHash: String(r.request_hash),
    correlationId: String(r.correlation_id),
    userId: (r.user_id as string | null) ?? null,
    eventId: String(r.event_id),
    seatIds: r.seat_ids as string[],
    amountCents: Number(r.amount_cents),
    state: r.state as TxState,
    decision: (r.decision as TxRecord['decision']) ?? null,
    reason: (r.reason as string | null) ?? null,
    fencingToken: (r.fencing_token as string | null) ?? null,
    authId: (r.auth_id as string | null) ?? null,
    receiptId: (r.receipt_id as string | null) ?? null,
    seatPhase: r.seat_phase as TxRecord['seatPhase'],
    billingPhase: r.billing_phase as TxRecord['billingPhase'],
    traceId: String(r.trace_id ?? ''),
    attempts: Number(r.attempts),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    completedAt: num(r.completed_at),
  };
}

export class PgTxRepository implements TxRepository {
  /** `logPool`: pool para `tx_log` (puede ir con commit asíncrono); por defecto, el mismo. */
  constructor(
    private readonly pool: pg.Pool,
    private readonly logPool: pg.Pool = pool,
  ) {}

  async insert(rec: TxRecord): Promise<'created' | 'exists'> {
    const keys = Object.keys(COLUMNS) as (keyof TxRecord)[];
    const res = await this.pool.query(
      `INSERT INTO transactions (${keys.map((k) => COLUMNS[k]).join(', ')})
       VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT DO NOTHING`,
      keys.map((k) => rec[k]),
    );
    return res.rowCount === 1 ? 'created' : 'exists';
  }

  async get(id: string): Promise<TxRecord | null> {
    const r = (await this.pool.query('SELECT * FROM transactions WHERE id = $1', [id])).rows[0] as Row | undefined;
    return r ? fromRow(r) : null;
  }

  async update(id: string, patch: Partial<TxRecord>): Promise<TxRecord> {
    const keys = (Object.keys(patch) as (keyof TxRecord)[]).filter((k) => k !== 'id' && patch[k] !== undefined);
    const sets = keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}`).join(', ');
    const r = (await this.pool.query(`UPDATE transactions SET ${sets} WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => patch[k])]))
      .rows[0] as Row | undefined;
    if (!r) throw new Error(`transaction ${id} not found`);
    return fromRow(r);
  }

  async log(txId: string, e: PhaseLog): Promise<void> {
    await this.logPool.query(
      `INSERT INTO tx_log (tx_id, phase, participant, started_at, duration_ms, outcome, http_status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [txId, e.phase, e.participant, e.startedAt, e.durationMs, e.outcome, e.httpStatus, e.detail?.slice(0, 500) ?? null],
    );
  }

  async logs(txId: string): Promise<PhaseLog[]> {
    const rows = (await this.pool.query('SELECT * FROM tx_log WHERE tx_id = $1 ORDER BY seq', [txId])).rows as Row[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      phase: r.phase as PhaseLog['phase'],
      participant: r.participant as PhaseLog['participant'],
      startedAt: Number(r.started_at),
      durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
      outcome: r.outcome as PhaseLog['outcome'],
      httpStatus: r.http_status === null ? null : Number(r.http_status),
      detail: (r.detail as string | null) ?? null,
    }));
  }

  async list(limit: number, state?: TxState): Promise<TxRecord[]> {
    const rows = state
      ? (await this.pool.query('SELECT * FROM transactions WHERE state = $1 ORDER BY created_at DESC LIMIT $2', [state, limit])).rows
      : (await this.pool.query('SELECT * FROM transactions ORDER BY created_at DESC LIMIT $1', [limit])).rows;
    return (rows as Row[]).map(fromRow);
  }

  /** "Arrienda" las tx estancadas tocando updated_at, con SKIP LOCKED (listo para N coordinadores). */
  async claimStale(olderThanMs: number, now: number, limit: number): Promise<TxRecord[]> {
    const rows = (
      await this.pool.query(
        `UPDATE transactions SET updated_at = $1
         WHERE id IN (
           SELECT id FROM transactions
           WHERE state = ANY($2::text[]) AND updated_at < $3
           ORDER BY updated_at LIMIT $4
           FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [now, NON_TERMINAL, now - olderThanMs, limit],
      )
    ).rows as Row[];
    return rows.map(fromRow);
  }

  async countByState(): Promise<Record<string, number>> {
    const rows = (await this.pool.query('SELECT state, count(*)::int AS n FROM transactions GROUP BY state')).rows as { state: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }

  async nonTerminalOlderThan(ms: number, now: number): Promise<number> {
    const r = (
      await this.pool.query('SELECT count(*)::int AS n FROM transactions WHERE state = ANY($1::text[]) AND created_at < $2', [NON_TERMINAL, now - ms])
    ).rows[0] as { n: number };
    return r.n;
  }

  async committedFor(eventId: string): Promise<{ txId: string; fencingToken: string | null; authId: string | null; amountCents: number; seatIds: string[] }[]> {
    const rows = (await this.pool.query("SELECT * FROM transactions WHERE event_id = $1 AND state = 'COMMITTED'", [eventId])).rows as Row[];
    return rows.map(fromRow).map((t) => ({ txId: t.id, fencingToken: t.fencingToken, authId: t.authId, amountCents: t.amountCents, seatIds: t.seatIds }));
  }
}
