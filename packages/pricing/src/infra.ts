import type { HttpClient, Logger, Migration } from '@skylock/shared';
import type pg from 'pg';
import type { GossipTransport, PullMsg, PullReply, PushMsg, PushReply, SnapshotStore } from './domain/gossip.js';
import type { GossipRecord, PricingState } from './domain/records.js';

/** Snapshot por réplica en `db_pricing_<N>` (nunca compartido: §13.3). */
export const PRICING_SNAPSHOT_MIGRATION: Migration = {
  id: '0002_pricing_snapshot',
  sql: `
    CREATE TABLE IF NOT EXISTS gossip_records (
      key        TEXT PRIMARY KEY,
      kind       TEXT   NOT NULL CHECK (kind IN ('base','occupancy','demand')),
      origin     TEXT   NOT NULL,
      updated_at BIGINT NOT NULL,
      record     JSONB  NOT NULL,
      saved_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `,
};

export class PgSnapshotStore implements SnapshotStore {
  constructor(private readonly pool: pg.Pool) {}

  async load(): Promise<GossipRecord[]> {
    const res = await this.pool.query<{ record: GossipRecord }>('SELECT record FROM gossip_records');
    return res.rows.map((r) => r.record);
  }

  /** El estado en memoria ya es el ganador LWW de todo lo visto, así que siempre domina al snapshot. */
  async save(records: GossipRecord[]): Promise<void> {
    if (records.length === 0) return;
    await this.pool.query(
      `INSERT INTO gossip_records (key, kind, origin, updated_at, record)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::jsonb[])
       ON CONFLICT (key) DO UPDATE
         SET kind = EXCLUDED.kind, origin = EXCLUDED.origin, updated_at = EXCLUDED.updated_at,
             record = EXCLUDED.record, saved_at = now()`,
      [
        records.map((r) => r.key),
        records.map((r) => r.kind),
        records.map((r) => r.origin),
        records.map((r) => r.updatedAt),
        records.map((r) => JSON.stringify(r)),
      ],
    );
  }
}

export class GossipHttpError extends Error {
  constructor(status: number, url: string) {
    super(`peer responded ${status} for ${url}`);
    this.name = 'GossipHttpError';
  }
}

export class HttpGossipTransport implements GossipTransport {
  constructor(
    private readonly http: HttpClient,
    private readonly peers: Record<string, string>,
  ) {}

  private async post<T>(peer: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
    const base = this.peers[peer];
    if (!base) throw new Error(`no URL for peer ${peer}`);
    const url = `${base}${path}`;
    const res = await this.http.request<T>({ method: 'POST', url, body, timeoutMs });
    if (res.status !== 200) throw new GossipHttpError(res.status, url);
    return res.body;
  }

  pull(peer: string, msg: PullMsg, timeoutMs: number): Promise<PullReply> {
    return this.post(peer, '/internal/gossip/pull', msg, timeoutMs);
  }

  push(peer: string, msg: PushMsg, timeoutMs: number): Promise<PushReply> {
    return this.post(peer, '/internal/gossip/push', msg, timeoutMs);
  }
}

interface SeatMapBody {
  seats: { zone: string; status: 'AVAILABLE' | 'LOCKED' | 'SOLD' }[];
}

/**
 * Ocupación por zona leída de la API de seat-lock (cualquier réplica; nunca su base de datos).
 * occupancy = (LOCKED + SOLD) / capacidad de la zona.
 */
export async function pollOccupancy(
  http: HttpClient,
  sources: string[],
  state: PricingState,
  logger: Logger,
  timeoutMs = 500,
): Promise<number> {
  let written = 0;
  for (const eventId of state.events()) {
    let body: SeatMapBody | null = null;
    for (const src of sources) {
      try {
        const res = await http.request<SeatMapBody>({
          method: 'GET',
          url: `${src}/v1/events/${encodeURIComponent(eventId)}/seats`,
          timeoutMs,
        });
        if (res.status === 200) {
          body = res.body;
          break;
        }
        if (res.status === 404) break; // evento sin asientos en seat-lock: solo precio base
      } catch (err) {
        logger.debug({ src, err: (err as Error).message }, 'occupancy source unavailable');
      }
    }
    if (!body) continue;
    const byZone = new Map<string, { cap: number; busy: number }>();
    for (const s of body.seats) {
      const z = byZone.get(s.zone) ?? { cap: 0, busy: 0 };
      z.cap++;
      if (s.status !== 'AVAILABLE') z.busy++;
      byZone.set(s.zone, z);
    }
    for (const zone of state.zones(eventId)) {
      const z = byZone.get(zone);
      if (!z || z.cap === 0) continue;
      if (state.setOccupancy(eventId, zone, Math.round((z.busy / z.cap) * 1e4) / 1e4, z.cap)) written++;
    }
  }
  return written;
}
