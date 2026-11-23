import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { Migration } from './db.js';
import { ProblemError, type ProblemInit } from './problem.js';

/** JSON canónico: claves ordenadas recursivamente, `undefined` omitido. Base del request_hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function requestHash(method: string, route: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method.toUpperCase()} ${route}\n${canonicalJson(body ?? null)}`)
    .digest('hex');
}

export type IdempotencyStatus = 'IN_PROGRESS' | 'COMPLETED';

export interface StoredResponse {
  status: number;
  body: unknown;
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  status: IdempotencyStatus;
  response: StoredResponse | null;
  expiresAt: number;
}

export type ReserveResult = { kind: 'new' } | { kind: 'existing'; record: IdempotencyRecord };

export interface IdempotencyStore {
  /** Reserva la key atómicamente. Si ya existe (y no expiró) devuelve el registro. */
  reserve(key: string, hash: string, nowMs: number, ttlMs: number): Promise<ReserveResult>;
  complete(key: string, response: StoredResponse): Promise<void>;
  /** Libera una reserva cuyo resultado no debe recordarse (fallo transitorio 5xx). */
  release(key: string): Promise<void>;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  async reserve(key: string, hash: string, nowMs: number, ttlMs: number): Promise<ReserveResult> {
    const existing = this.records.get(key);
    if (existing && existing.expiresAt > nowMs) return { kind: 'existing', record: { ...existing } };
    this.records.set(key, { key, requestHash: hash, status: 'IN_PROGRESS', response: null, expiresAt: nowMs + ttlMs });
    return { kind: 'new' };
  }

  async complete(key: string, response: StoredResponse): Promise<void> {
    const r = this.records.get(key);
    if (r) this.records.set(key, { ...r, status: 'COMPLETED', response });
  }

  async release(key: string): Promise<void> {
    this.records.delete(key);
  }
}

export const IDEMPOTENCY_MIGRATION: Migration = {
  id: '0001_idempotency',
  sql: `
    CREATE TABLE IF NOT EXISTS idempotency (
      key            TEXT PRIMARY KEY,
      request_hash   TEXT        NOT NULL,
      status         TEXT        NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED')),
      response_status INT,
      response_json  JSONB,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at     TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idempotency_expires_at_idx ON idempotency (expires_at);
  `,
};

interface IdempotencyRow {
  key: string;
  request_hash: string;
  status: IdempotencyStatus;
  response_status: number | null;
  response_json: unknown;
  expires_at: Date;
}

export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly pool: Pool) {}

  async reserve(key: string, hash: string, nowMs: number, ttlMs: number): Promise<ReserveResult> {
    // Una fila expirada se reemplaza en el mismo INSERT (ON CONFLICT ... WHERE expirada).
    const inserted = await this.pool.query(
      `INSERT INTO idempotency (key, request_hash, status, expires_at)
       VALUES ($1, $2, 'IN_PROGRESS', to_timestamp($3 / 1000.0))
       ON CONFLICT (key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, status = 'IN_PROGRESS',
             response_status = NULL, response_json = NULL, created_at = now(), expires_at = EXCLUDED.expires_at
         WHERE idempotency.expires_at <= to_timestamp($4 / 1000.0)
       RETURNING key`,
      [key, hash, nowMs + ttlMs, nowMs],
    );
    if (inserted.rowCount === 1) return { kind: 'new' };
    const res = await this.pool.query<IdempotencyRow>(
      'SELECT key, request_hash, status, response_status, response_json, expires_at FROM idempotency WHERE key = $1',
      [key],
    );
    const row = res.rows[0];
    if (!row) return this.reserve(key, hash, nowMs, ttlMs);
    return {
      kind: 'existing',
      record: {
        key: row.key,
        requestHash: row.request_hash,
        status: row.status,
        response: row.response_status === null ? null : { status: row.response_status, body: row.response_json },
        expiresAt: row.expires_at.getTime(),
      },
    };
  }

  async complete(key: string, response: StoredResponse): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency SET status = 'COMPLETED', response_status = $2, response_json = $3 WHERE key = $1`,
      [key, response.status, JSON.stringify(response.body ?? null)],
    );
  }

  async release(key: string): Promise<void> {
    await this.pool.query(`DELETE FROM idempotency WHERE key = $1 AND status = 'IN_PROGRESS'`, [key]);
  }
}

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replay: boolean;
}

export interface IdempotentRequest {
  key: string;
  hash: string;
  nowMs: number;
  ttlMs: number;
}

/**
 * Ejecuta `exec` como máximo una vez por key (§5.2):
 *  - misma key + mismo hash ya completada ⇒ devuelve la respuesta guardada (`replay: true`);
 *  - misma key + distinto hash ⇒ 409 IDEMPOTENCY_KEY_REUSE;
 *  - misma key aún en curso ⇒ 409 IDEMPOTENCY_IN_PROGRESS (reintentable).
 * Los errores de negocio 4xx se recuerdan (son "la respuesta"); los 5xx/transitorios
 * liberan la key para que un reintento vuelva a ejecutar.
 */
export async function runIdempotent<T>(
  store: IdempotencyStore,
  req: IdempotentRequest,
  exec: () => Promise<{ status: number; body: T }>,
): Promise<IdempotentResult<T>> {
  const reserved = await store.reserve(req.key, req.hash, req.nowMs, req.ttlMs);
  if (reserved.kind === 'existing') {
    const rec = reserved.record;
    if (rec.requestHash !== req.hash) {
      throw new ProblemError({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSE',
        detail: 'The Idempotency-Key was already used with a different request body',
        retryable: false,
      });
    }
    if (rec.status === 'IN_PROGRESS' || rec.response === null) {
      throw new ProblemError({ status: 409, code: 'IDEMPOTENCY_IN_PROGRESS', retryable: true, retryAfterMs: 200 });
    }
    if (rec.response.status >= 400) throw new ProblemError(rec.response.body as ProblemInit);
    return { status: rec.response.status, body: rec.response.body as T, replay: true };
  }

  try {
    const out = await exec();
    await store.complete(req.key, out);
    return { ...out, replay: false };
  } catch (err) {
    if (err instanceof ProblemError && err.status < 500 && err.status !== 429) {
      await store.complete(req.key, { status: err.status, body: err.toInit() });
    } else {
      await store.release(req.key);
    }
    throw err;
  }
}
