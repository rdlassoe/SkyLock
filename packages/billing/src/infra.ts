import type { HttpClient, Migration } from '@skylock/shared';
import type pg from 'pg';
import type { WalEntry } from './domain/ledger.js';
import type { BillingStore, NodeState, PeerPort, ReplicateMsg, ReplicateReply } from './domain/node.js';

/** Base `db_billing_<N>`, exclusiva de este nodo (ADR-0002 D1): replicar de verdad exige dos copias. */
export const BILLING_WAL_MIGRATION: Migration = {
  id: '0002_billing_wal',
  sql: `
    CREATE TABLE IF NOT EXISTS node_state (
      id         SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      role       TEXT   NOT NULL CHECK (role IN ('PRIMARY','PASSIVE')),
      epoch      INT    NOT NULL CHECK (epoch >= 1),
      commit_lsn BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS replication_log (
      lsn        BIGINT PRIMARY KEY CHECK (lsn > 0),
      epoch      INT    NOT NULL,
      entry      JSONB  NOT NULL,
      -- Defensa en profundidad: un txId solo puede autorizarse una vez en el WAL de este nodo.
      auth_tx_id TEXT GENERATED ALWAYS AS (CASE WHEN entry->>'op' = 'AUTHORIZE' THEN entry->>'txId' END) STORED,
      appended_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS replication_log_auth_tx_uq ON replication_log (auth_tx_id) WHERE auth_tx_id IS NOT NULL;
  `,
};

export class PgBillingStore implements BillingStore {
  constructor(private readonly pool: pg.Pool) {}

  async load(): Promise<{ state: NodeState | null; entries: WalEntry[] }> {
    const st = (
      await this.pool.query<{ role: 'PRIMARY' | 'PASSIVE'; epoch: number; commit_lsn: string }>(
        'SELECT role, epoch, commit_lsn FROM node_state WHERE id = 1',
      )
    ).rows[0];
    const rows = (
      await this.pool.query<{ lsn: string; epoch: number; entry: WalEntry['op'] }>(
        'SELECT lsn, epoch, entry FROM replication_log ORDER BY lsn',
      )
    ).rows;
    const entries = rows.map((r) => ({ lsn: Number(r.lsn), epoch: r.epoch, op: r.entry }));
    entries.forEach((e, i) => {
      if (e.lsn !== i + 1) throw new Error(`replication_log gap at ${i + 1}`);
    });
    return { state: st ? { role: st.role, epoch: st.epoch, commitLsn: Number(st.commit_lsn) } : null, entries };
  }

  async saveState(s: NodeState): Promise<void> {
    await this.pool.query(
      `INSERT INTO node_state (id, role, epoch, commit_lsn) VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET role = $1, epoch = $2, commit_lsn = $3, updated_at = now()`,
      [s.role, s.epoch, s.commitLsn],
    );
  }

  async append(entries: WalEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await this.pool.query(
      'INSERT INTO replication_log (lsn, epoch, entry) SELECT * FROM unnest($1::bigint[], $2::int[], $3::jsonb[])',
      [entries.map((e) => e.lsn), entries.map((e) => e.epoch), entries.map((e) => JSON.stringify(e.op))],
    );
  }

  async truncateFrom(lsn: number): Promise<void> {
    await this.pool.query('DELETE FROM replication_log WHERE lsn >= $1', [lsn]);
  }

  async readFrom(from: number): Promise<WalEntry[]> {
    const rows = (
      await this.pool.query<{ lsn: string; epoch: number; entry: WalEntry['op'] }>(
        'SELECT lsn, epoch, entry FROM replication_log WHERE lsn >= $1 ORDER BY lsn',
        [from],
      )
    ).rows;
    return rows.map((r) => ({ lsn: Number(r.lsn), epoch: r.epoch, op: r.entry }));
  }
}

/** Replicación al peer por el proxy dirigido de Toxiproxy (bl-1-2 / bl-2-1). */
export class HttpBillingPeer implements PeerPort {
  constructor(
    private readonly http: HttpClient,
    private readonly peerUrl: string,
  ) {}

  async replicate(msg: ReplicateMsg, timeoutMs: number): Promise<ReplicateReply> {
    const res = await this.http.request<ReplicateReply>({
      method: 'POST',
      url: `${this.peerUrl}/internal/replicate`,
      body: msg,
      timeoutMs,
    });
    if (res.status !== 200) throw new Error(`peer replicate → ${res.status}`);
    return res.body;
  }
}
