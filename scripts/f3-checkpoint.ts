/**
 * Checkpoint F3 (pricing + gossip) contra el stack real:
 *   1. Un rebase en pricing-1 converge en las 3 réplicas en < 3 s (RF-PRICE-03).
 *   2. La ocupación real de seat-lock llega al precio de las 3 réplicas.
 *   3. Demanda concurrente en las 3 réplicas sin pérdidas; Idempotency-Key no duplica (RF-PRICE-08).
 *   4. Con una réplica muerta (kill -9) las otras dos convergen en < 3 s (RNF-07); al volver se pone al día.
 *   5. Partición: la aislada sirve stale=true y al sanar NO pisa el dato más nuevo (RF-PRICE-06).
 * Uso: npx tsx scripts/f3-checkpoint.ts → artifacts/f3/checkpoint-<ts>.json
 */
import { randomUUID } from 'node:crypto';
import { ADMIN_TOKEN, Checkpoint, http, isolate, kill, seatLockLeaderPort, tryHttp, waitFor } from './lib/harness.js';

const REPLICAS: Record<number, { port: number; container: string }> = {
  1: { port: 7201, container: 'skylock-pricing-1' },
  2: { port: 7202, container: 'skylock-pricing-2' },
  3: { port: 7203, container: 'skylock-pricing-3' },
};
const url = (id: number, path: string): string => `http://localhost:${REPLICAS[id]?.port ?? 0}${path}`;

interface ZonePrice {
  zone: string;
  basePrice: number;
  currentPrice: number;
  occupancy: number;
  demand: number;
  normalizedDemand: number;
}
interface PricingView {
  stale: boolean;
  converged: boolean;
  zones: ZonePrice[];
}
interface GossipState {
  digestHash: string;
  converged: boolean;
  stale: boolean;
  round: number;
}

const cp = new Checkpoint('F3');

async function view(id: number, eventId: string): Promise<PricingView | null> {
  const r = await tryHttp<PricingView>('GET', url(id, `/v1/pricing/${eventId}`));
  return r?.status === 200 ? r.json : null;
}

async function zoneOn(id: number, eventId: string, zone: string): Promise<ZonePrice | null> {
  return (await view(id, eventId))?.zones.find((z) => z.zone === zone) ?? null;
}

async function gossip(id: number): Promise<GossipState | null> {
  const r = await tryHttp<GossipState>('GET', url(id, '/v1/gossip/state'));
  return r?.status === 200 ? r.json : null;
}

/** Todas las réplicas indicadas cumplen el predicado y comparten el mismo digest. */
async function convergedOn(
  ids: number[],
  eventId: string,
  zone: string,
  pred: (z: ZonePrice) => boolean,
): Promise<ZonePrice[] | null> {
  const zs = await Promise.all(ids.map((id) => zoneOn(id, eventId, zone)));
  if (zs.some((z) => z === null || !pred(z))) return null;
  const gs = await Promise.all(ids.map(gossip));
  if (gs.some((g) => g === null) || new Set(gs.map((g) => g?.digestHash)).size !== 1) return null;
  return zs as ZonePrice[];
}

async function rebase(id: number, eventId: string, zone: string, basePrice: number): Promise<void> {
  const r = await http(
    'POST',
    url(id, `/v1/pricing/${eventId}/rebase`),
    { zone, basePrice },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  if (r.status !== 200) throw new Error(`rebase en ${id} → ${r.status} ${JSON.stringify(r.json)}`);
}

async function main(): Promise<void> {
  const all = [1, 2, 3];
  await waitFor(
    '3 réplicas de pricing',
    async () => ((await Promise.all(all.map(gossip))).every(Boolean) ? true : null),
    30_000,
  );
  const eventId = `F3-${Date.now()}`;

  // Evento real en seat-lock (para la ocupación): zona A = 20 asientos, zona B = 10.
  const slPort = await seatLockLeaderPort();
  const seed = await http(
    'POST',
    `http://localhost:${slPort}/v1/events`,
    {
      eventId,
      name: 'Checkpoint F3',
      zones: [
        { zone: 'A', rows: 2, seatsPerRow: 10 },
        { zone: 'B', rows: 1, seatsPerRow: 10 },
      ],
    },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  if (seed.status !== 201) throw new Error(`seed seat-lock → ${seed.status}`);

  // ── 1. Convergencia de un rebase ────────────────────────────────────────
  const t0 = performance.now();
  await rebase(1, eventId, 'A', 10_000);
  await rebase(1, eventId, 'B', 20_000);
  const { ms: convMs } = await waitFor(
    'rebase convergido en 3 réplicas',
    () => convergedOn(all, eventId, 'A', (z) => z.basePrice === 10_000),
    10_000,
    25,
  );
  const convergeMs = Math.round(performance.now() - t0);
  cp.evidence.rebaseConvergence = { convergeMs, pollMs: convMs };
  cp.check(
    'CONV-1',
    'rebase en pricing-1 visible y con digest idéntico en las 3 réplicas',
    convergeMs,
    '< 3000 ms',
    convergeMs < 3000,
  );

  // ── 2. Ocupación real desde seat-lock ───────────────────────────────────
  const lock = await http('POST', `http://localhost:${slPort}/v1/locks`, {
    eventId,
    txId: randomUUID(),
    ttlMs: 60_000,
    seatIds: Array.from({ length: 10 }, (_, i) => `${eventId}:A:1${String.fromCharCode(65 + i)}`),
  });
  if (lock.status !== 201) throw new Error(`lock seat-lock → ${lock.status} ${JSON.stringify(lock.json)}`);
  const { value: occZones, ms: occMs } = await waitFor(
    'ocupación propagada',
    () => convergedOn(all, eventId, 'A', (z) => z.occupancy === 0.5),
    10_000,
    100,
  );
  cp.evidence.occupancy = { ms: occMs, zoneA: occZones[0] };
  // 10000 · (1 + 0.5 · 0.5²) = 11250
  cp.check(
    'OCC',
    'ocupación 0.5 (10/20 bloqueados) y precio 11250 en las 3 réplicas',
    occZones.map((z) => z.currentPrice).join('/'),
    '11250 ×3',
    occZones.every((z) => z.currentPrice === 11_250),
  );

  // ── 3. Demanda concurrente + idempotencia ───────────────────────────────
  const keys = all.flatMap((id) => Array.from({ length: 5 }, () => ({ id, key: randomUUID() })));
  await Promise.all(
    keys.map(({ id, key }) =>
      http('POST', url(id, `/v1/pricing/${eventId}/demand`), { zone: 'A', delta: 1 }, { 'idempotency-key': key }),
    ),
  );
  const replayKey = keys[0]?.key ?? '';
  const replays = await Promise.all(
    Array.from({ length: 5 }, () =>
      http('POST', url(1, `/v1/pricing/${eventId}/demand`), { zone: 'A', delta: 1 }, { 'idempotency-key': replayKey }),
    ),
  );
  const replayed = replays.filter((r) => r.headers.get('idempotent-replay') === 'true').length;
  const { value: demandZones } = await waitFor(
    'demanda convergida',
    () => convergedOn(all, eventId, 'A', (z) => z.demand === 15),
    10_000,
    50,
  );
  // 15/20 = 0.75 → 10000 · (1 + 0.125 + 0.3 · 0.75) = 13500
  cp.evidence.demand = { zoneA: demandZones[0], replayed };
  cp.check(
    'DEMAND',
    '15 incrementos repartidos en 3 réplicas ⇒ demanda 15 y precio 13500 en todas',
    demandZones.map((z) => `${z.demand}:${z.currentPrice}`).join('/'),
    '15:13500 ×3',
    demandZones.every((z) => z.currentPrice === 13_500),
  );
  cp.check(
    'IDEMP',
    'reintentos con la misma Idempotency-Key no suman demanda',
    `${replayed}/5 replay, demanda ${demandZones[0]?.demand}`,
    '5/5 replay, demanda 15',
    replayed === 5 && demandZones[0]?.demand === 15,
  );

  // ── 4. Una réplica muerta ───────────────────────────────────────────────
  await new Promise((r) => setTimeout(r, 1200)); // al menos un snapshot periódico tras la demanda
  const restart3 = await kill(cp, REPLICAS[3]?.container ?? '');
  const tk = performance.now();
  await rebase(2, eventId, 'A', 12_000);
  await waitFor(
    '1 y 2 convergen sin la 3',
    () => convergedOn([1, 2], eventId, 'A', (z) => z.basePrice === 12_000),
    10_000,
    25,
  );
  const twoMs = Math.round(performance.now() - tk);
  const g1 = await gossip(1);
  cp.check('CONV-2', 'con pricing-3 caída, un rebase en pricing-2 converge en 1 y 2', twoMs, '< 3000 ms', twoMs < 3000);
  cp.evidence.oneDown = { convergeMs: twoMs, gossip1: g1 };
  restart3();
  const { ms: rejoinMs } = await waitFor(
    'pricing-3 se pone al día',
    () => convergedOn(all, eventId, 'A', (z) => z.basePrice === 12_000 && z.demand === 15),
    30_000,
    100,
  );
  cp.check('REJOIN', 'pricing-3 vuelve (snapshot + gossip) con base 12000 y demanda 15', rejoinMs, '< 30000 ms', true);

  // ── 5. Partición: la aislada no pisa datos más nuevos ───────────────────
  const healPartition = await isolate(cp, 'pr', 3, [1, 2]);
  await rebase(3, eventId, 'A', 9_000); // escritura más VIEJA, en la minoría
  await new Promise((r) => setTimeout(r, 300));
  await rebase(1, eventId, 'A', 15_000); // escritura más NUEVA, en la mayoría
  const { value: staleView } = await waitFor(
    'pricing-3 marca stale',
    async () => {
      const v = await view(3, eventId);
      return v?.stale ? v : null;
    },
    5000,
    50,
  );
  cp.check(
    'STALE',
    'la réplica aislada sigue sirviendo su último estado con stale=true',
    `stale=${staleView.stale} base=${staleView.zones.find((z) => z.zone === 'A')?.basePrice}`,
    'stale=true base=9000',
    staleView.stale && staleView.zones.find((z) => z.zone === 'A')?.basePrice === 9_000,
  );
  await healPartition();
  const th = performance.now();
  const { value: healed } = await waitFor(
    'convergencia tras sanar',
    () => convergedOn(all, eventId, 'A', (z) => z.basePrice === 15_000),
    10_000,
    25,
  );
  const healMs = Math.round(performance.now() - th);
  cp.evidence.partition = { healMs, bases: healed.map((z) => z.basePrice) };
  cp.check(
    'LWW',
    'al sanar gana la escritura más nueva (15000) en las 3 réplicas',
    `${healed.map((z) => z.basePrice).join('/')} en ${healMs} ms`,
    '15000 ×3 < 3000 ms',
    healMs < 3000,
  );

  const metrics = await http<string>('GET', url(1, '/metrics'));
  cp.evidence.gossipMetrics = String(metrics.json)
    .split('\n')
    .filter((l) => /^(gossip_rounds_total|gossip_bytes_total|gossip_rejected_future_total|pricing_converged)/.test(l));
}

void cp.run(main);
