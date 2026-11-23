import { canonicalJson, type Clock } from '@skylock/shared';
import { createHash } from 'node:crypto';
import { computePrice, type PriceParams } from './price.js';

/** Metadatos LWW comunes. `version` es el contador monotónico del ORIGEN (para el version vector). */
interface RecordMeta {
  key: string;
  eventId: string;
  zone: string;
  updatedAt: number;
  origin: string;
  version: number;
}

/** Precio base de una zona (escrito por `rebase`/seed). Registro LWW. */
export interface BaseRecord extends RecordMeta {
  kind: 'base';
  basePrice: number;
}

/** Ocupación observada en seat-lock. Registro LWW: cualquier réplica la refresca. */
export interface OccupancyRecord extends RecordMeta {
  kind: 'occupancy';
  occupancy: number;
  capacity: number;
}

/**
 * Demanda de UNA réplica (clave incluye el origen ⇒ único escritor). Así LWW no pierde
 * incrementos concurrentes: equivale a un G-Counter por ventana (ADR-0004 §1).
 */
export interface DemandRecord extends RecordMeta {
  kind: 'demand';
  buckets: { startMs: number; count: number }[];
}

export type GossipRecord = BaseRecord | OccupancyRecord | DemandRecord;

export type DigestEntry = [updatedAt: number, origin: string, version: number];

export interface Digest {
  nodeId: string;
  versionVector: Record<string, number>;
  entries: Record<string, DigestEntry>;
  hash: string;
}

export interface MergeResult {
  applied: number;
  ignoredOlder: number;
  rejectedFuture: number;
  changed: GossipRecord[];
}

export interface ZonePrice {
  zone: string;
  basePrice: number;
  currentPrice: number;
  occupancy: number;
  capacity: number | null;
  demand: number;
  normalizedDemand: number;
  surge: number;
  updatedAt: number;
  origin: string;
}

export const keyOf = {
  base: (eventId: string, zone: string) => `b|${eventId}|${zone}`,
  occupancy: (eventId: string, zone: string) => `o|${eventId}|${zone}`,
  demand: (eventId: string, zone: string, origin: string) => `d|${eventId}|${zone}|${origin}`,
};

/**
 * Last-Writer-Wins por (updatedAt, origin): desempate determinista por nodeId (RF-PRICE-02).
 * Pierde la escritura concurrente "perdedora": aceptable porque base y ocupación son registros
 * que se reescriben, no acumulados; la demanda no se pierde porque cada slice tiene un solo escritor.
 */
export function isNewer(
  a: Pick<GossipRecord, 'updatedAt' | 'origin'>,
  b: Pick<GossipRecord, 'updatedAt' | 'origin'>,
): boolean {
  return a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.origin > b.origin);
}

export interface StateOptions {
  maxClockSkewMs: number;
  demandWindowMs: number;
  bucketMs: number;
  demandNormalizer: number;
  price: PriceParams;
}

/** Estado replicado de UNA réplica de pricing. Sin red ni base de datos. */
export class PricingState {
  private readonly records = new Map<string, GossipRecord>();
  private counter = 0;

  constructor(
    readonly nodeId: string,
    private readonly clock: Clock,
    private readonly opts: StateOptions,
  ) {}

  // ── Escrituras locales ─────────────────────────────────────────────────────

  private stamp(key: string): { updatedAt: number; origin: string; version: number } {
    const prev = this.records.get(key);
    // El origen nunca escribe con un updatedAt menor o igual al suyo previo (orden local estricto).
    const updatedAt = Math.max(this.clock.now(), (prev?.updatedAt ?? 0) + 1);
    return { updatedAt, origin: this.nodeId, version: ++this.counter };
  }

  rebase(eventId: string, zone: string, basePrice: number): BaseRecord {
    const key = keyOf.base(eventId, zone);
    const rec: BaseRecord = { kind: 'base', key, eventId, zone, basePrice, ...this.stamp(key) };
    this.records.set(key, rec);
    return rec;
  }

  /** Solo escribe si el valor cambió: evita que tres réplicas reescriban lo mismo cada 2 s. */
  setOccupancy(eventId: string, zone: string, occupancy: number, capacity: number): OccupancyRecord | null {
    const key = keyOf.occupancy(eventId, zone);
    const prev = this.records.get(key) as OccupancyRecord | undefined;
    if (prev && Math.abs(prev.occupancy - occupancy) < 1e-9 && prev.capacity === capacity) return null;
    const rec: OccupancyRecord = { kind: 'occupancy', key, eventId, zone, occupancy, capacity, ...this.stamp(key) };
    this.records.set(key, rec);
    return rec;
  }

  addDemand(eventId: string, zone: string, delta: number): DemandRecord {
    const key = keyOf.demand(eventId, zone, this.nodeId);
    const prev = this.records.get(key) as DemandRecord | undefined;
    const now = this.clock.now();
    const start = Math.floor(now / this.opts.bucketMs) * this.opts.bucketMs;
    // Ventana deslizante con decaimiento: se descartan los buckets fuera de la ventana (RF-PRICE-05).
    const buckets = (prev?.buckets ?? [])
      .filter((b) => b.startMs > now - this.opts.demandWindowMs)
      .map((b) => ({ ...b }));
    const current = buckets.find((b) => b.startMs === start);
    if (current) current.count += delta;
    else buckets.push({ startMs: start, count: delta });
    const rec: DemandRecord = { kind: 'demand', key, eventId, zone, buckets, ...this.stamp(key) };
    this.records.set(key, rec);
    return rec;
  }

  // ── Merge (anti-entropía) ──────────────────────────────────────────────────

  merge(incoming: GossipRecord[]): MergeResult {
    const res: MergeResult = { applied: 0, ignoredOlder: 0, rejectedFuture: 0, changed: [] };
    const horizon = this.clock.now() + this.opts.maxClockSkewMs;
    for (const rec of incoming) {
      // Un reloj adelantado no puede "congelar" un registro para siempre (ADR-0004 §3).
      if (rec.updatedAt > horizon) {
        res.rejectedFuture++;
        continue;
      }
      if (rec.origin === this.nodeId) this.counter = Math.max(this.counter, rec.version);
      const cur = this.records.get(rec.key);
      if (cur && !isNewer(rec, cur)) {
        res.ignoredOlder++;
        continue;
      }
      this.records.set(rec.key, structuredClone(rec));
      res.applied++;
      res.changed.push(rec);
    }
    return res;
  }

  // ── Digest ─────────────────────────────────────────────────────────────────

  digest(): Digest {
    const entries: Record<string, DigestEntry> = {};
    const versionVector: Record<string, number> = {};
    for (const r of this.records.values()) {
      entries[r.key] = [r.updatedAt, r.origin, r.version];
      versionVector[r.origin] = Math.max(versionVector[r.origin] ?? 0, r.version);
    }
    const hash = createHash('sha256').update(canonicalJson(entries)).digest('hex').slice(0, 16);
    return { nodeId: this.nodeId, versionVector, entries, hash };
  }

  /** Compara con el digest remoto: qué le falta al remoto (`newer`) y qué me falta a mí (`want`). */
  diff(remote: Record<string, DigestEntry>): { newer: GossipRecord[]; want: string[] } {
    const newer: GossipRecord[] = [];
    const want: string[] = [];
    for (const r of this.records.values()) {
      const e = remote[r.key];
      if (!e || isNewer(r, { updatedAt: e[0], origin: e[1] })) newer.push(r);
    }
    for (const [key, e] of Object.entries(remote)) {
      const mine = this.records.get(key);
      if (!mine || isNewer({ updatedAt: e[0], origin: e[1] }, mine)) want.push(key);
    }
    return { newer, want };
  }

  get(keys: string[]): GossipRecord[] {
    return keys.flatMap((k) => {
      const r = this.records.get(k);
      return r ? [r] : [];
    });
  }

  all(): GossipRecord[] {
    return [...this.records.values()];
  }

  size(): number {
    return this.records.size;
  }

  // ── Lectura: precio derivado del estado replicado ─────────────────────────

  events(): string[] {
    return [...new Set([...this.records.values()].filter((r) => r.kind === 'base').map((r) => r.eventId))];
  }

  zones(eventId: string): string[] {
    return [...this.records.values()]
      .filter((r): r is BaseRecord => r.kind === 'base' && r.eventId === eventId)
      .map((r) => r.zone)
      .sort();
  }

  demandOf(eventId: string, zone: string): number {
    const now = this.clock.now();
    let total = 0;
    for (const r of this.records.values()) {
      if (r.kind !== 'demand' || r.eventId !== eventId || r.zone !== zone) continue;
      for (const b of r.buckets) if (b.startMs > now - this.opts.demandWindowMs) total += b.count;
    }
    return total;
  }

  /**
   * El precio NO se replica: se deriva de forma determinista de base + ocupación + demanda.
   * Cuando el estado converge, el precio converge (mismo resultado en todas las réplicas).
   */
  quote(eventId: string, zone: string): ZonePrice | null {
    const base = this.records.get(keyOf.base(eventId, zone)) as BaseRecord | undefined;
    if (!base) return null;
    const occ = this.records.get(keyOf.occupancy(eventId, zone)) as OccupancyRecord | undefined;
    const demand = this.demandOf(eventId, zone);
    const normalizer = occ?.capacity && occ.capacity > 0 ? occ.capacity : this.opts.demandNormalizer;
    const normalizedDemand = Math.min(1, demand / normalizer);
    const occupancy = occ?.occupancy ?? 0;
    const currentPrice = computePrice({ basePrice: base.basePrice, occupancy, normalizedDemand }, this.opts.price);
    const contributing = [...this.records.values()].filter((r) => r.eventId === eventId && r.zone === zone);
    return {
      zone,
      basePrice: base.basePrice,
      currentPrice,
      occupancy,
      capacity: occ?.capacity ?? null,
      demand,
      normalizedDemand: Math.round(normalizedDemand * 1e4) / 1e4,
      surge: Math.round((currentPrice / base.basePrice) * 1000) / 1000,
      updatedAt: Math.max(...contributing.map((r) => r.updatedAt)),
      origin: base.origin,
    };
  }
}
