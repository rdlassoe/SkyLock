import type { Migration } from '@skylock/shared';
import type pg from 'pg';
import type { LogStore, NodeMeta } from '../domain/ports.js';
import type { Command, LogEntry, NodeId } from '../domain/types.js';

/**
 * Esquema durable de una réplica (base `db_seatlock_<N>`, exclusiva de ese nodo — ADR-0002 D1).
 * `lock_log` es la fuente de verdad; asientos y locks se reconstruyen aplicándolo (ADR-0003 §2).
 */
export const SEATLOCK_LOG_MIGRATION: Migration = {
  id: '0002_seatlock_log',
  sql: `
    CREATE TABLE IF NOT EXISTS node_meta (
      id         SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      term       INT    NOT NULL DEFAULT 0 CHECK (term >= 0),
      voted_for  INT,
      commit_lsn BIGINT NOT NULL DEFAULT 0 CHECK (commit_lsn >= 0)
    );
    INSERT INTO node_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS lock_log (
      lsn         BIGINT PRIMARY KEY CHECK (lsn > 0),
      term        INT    NOT NULL CHECK (term > 0),
      cmd         JSONB  NOT NULL,
      appended_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `,
};

interface MetaRow {
  term: number;
  voted_for: number | null;
  commit_lsn: string;
}

interface LogRow {
  lsn: string;
  term: number;
  cmd: Command;
}

export class PgLogStore implements LogStore {
  constructor(private readonly pool: pg.Pool) {}

  async load(): Promise<{ meta: NodeMeta; entries: LogEntry[] }> {
    const meta = (await this.pool.query<MetaRow>('SELECT term, voted_for, commit_lsn FROM node_meta WHERE id = 1')).rows[0];
    const rows = (await this.pool.query<LogRow>('SELECT lsn, term, cmd FROM lock_log ORDER BY lsn')).rows;
    const entries = rows.map((r) => ({ lsn: Number(r.lsn), term: r.term, cmd: r.cmd }));
    entries.forEach((e, i) => {
      if (e.lsn !== i + 1) throw new Error(`lock_log has a gap at lsn ${i + 1}`);
    });
    return {
      meta: { term: meta?.term ?? 0, votedFor: meta?.voted_for ?? null, commitLsn: Number(meta?.commit_lsn ?? 0) },
      entries,
    };
  }

  async saveVote(term: number, votedFor: NodeId | null): Promise<void> {
    await this.pool.query('UPDATE node_meta SET term = $1, voted_for = $2 WHERE id = 1', [term, votedFor]);
  }

  async append(entries: LogEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await this.pool.query(
      `INSERT INTO lock_log (lsn, term, cmd)
       SELECT * FROM unnest($1::bigint[], $2::int[], $3::jsonb[])`,
      [entries.map((e) => e.lsn), entries.map((e) => e.term), entries.map((e) => JSON.stringify(e.cmd))],
    );
  }

  async truncateFrom(fromLsn: number): Promise<void> {
    await this.pool.query('DELETE FROM lock_log WHERE lsn >= $1', [fromLsn]);
  }

  async saveCommitLsn(lsn: number): Promise<void> {
    await this.pool.query('UPDATE node_meta SET commit_lsn = GREATEST(commit_lsn, $1) WHERE id = 1', [lsn]);
  }
}
