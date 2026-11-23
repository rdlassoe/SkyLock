/**
 * Checkpoint F5 (booking 2PC) contra el stack real:
 *   1. 1000 reservas concurrentes sobre 50 asientos ⇒ exactamente 50 COMMITTED, 950 rechazos,
 *      y auditoría cruzada seat-lock ↔ billing ↔ booking (0 sobreventa, 0 cobro sin asiento).
 *   2. Fallo en prepare (billing 500) ⇒ ABORTED, asiento libre, 0 cobros.
 *   3. Fallo transitorio en commit (capture 503) ⇒ 202 COMMITTING y el recovery la completa.
 *   4. Lease del asiento vencido antes del commit ⇒ saga de compensación (asiento libre, cobro reembolsado).
 *   5. docker kill del coordinador con transacciones a medias ⇒ al volver, todas terminan coherentes.
 * Uso: npx tsx scripts/f5-checkpoint.ts → artifacts/f5/checkpoint-<ts>.json
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Coordinator } from '../packages/booking/src/domain/coordinator.js';
import {
  ADMIN_TOKEN,
  Checkpoint,
  docker,
  http,
  injectFault,
  seatLockLeaderPort,
  tryHttp,
  waitFor,
} from './lib/harness.js';

const BOOKING = 'http://localhost:7300';
const PRICING = ['http://localhost:7201', 'http://localhost:7202', 'http://localhost:7203'];
const SEATLOCK = ['http://localhost:7001', 'http://localhost:7002', 'http://localhost:7003'];
const BILLING = ['http://localhost:7401', 'http://localhost:7402'];

interface Detail {
  transactionId: string;
  state: string;
  reason: string | null;
  fencingToken: string | null;
  seatIds: string[];
  amountCents: number;
  phases: { phase: string; participant: string; outcome: string; detail: string | null }[];
}

const cp = new Checkpoint('F5');

let cachedPrimary: string | null = null;

/** Primario de billing (cacheado; se redescubre si deja de responder como PRIMARY). */
async function billingPrimary(): Promise<string> {
  if (cachedPrimary) return cachedPrimary;
  const { value } = await waitFor(
    'primario de billing',
    async () => {
      for (const b of BILLING) {
        const r = await tryHttp<{ role: string }>('GET', `${b}/v1/replication/state`);
        if (r?.json.role === 'PRIMARY') return b;
      }
      return null;
    },
    15_000,
  );
  cachedPrimary = value;
  return value;
}

async function seedEvent(eventId: string, rows: number, price: number): Promise<string[]> {
  const sl = await seatLockLeaderPort();
  const r = await http(
    'POST',
    `http://localhost:${sl}/v1/events`,
    { eventId, name: eventId, zones: [{ zone: 'A', rows, seatsPerRow: 10 }] },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  if (r.status !== 201) throw new Error(`seed seat-lock ${r.status}`);
  const rb = await http(
    'POST',
    `${PRICING[0]}/v1/pricing/${eventId}/rebase`,
    { zone: 'A', basePrice: price },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  if (rb.status !== 200) throw new Error(`rebase ${rb.status}`);
  await waitFor(
    'precio en las 3 réplicas',
    async () => {
      const all = await Promise.all(PRICING.map((p) => tryHttp('GET', `${p}/v1/pricing/${eventId}`)));
      return all.every((x) => x?.status === 200) ? true : null;
    },
    10_000,
  );
  const seats = (
    await http<{ seats: { seatId: string }[] }>('GET', `http://localhost:${sl}/v1/events/${eventId}/seats`)
  ).json.seats;
  return seats.map((s) => s.seatId);
}

function reserve(key: string, eventId: string, seatIds: string[]) {
  return http<{ transactionId?: string; status?: string; code?: string; detail?: string }>(
    'POST',
    `${BOOKING}/v1/reservations`,
    { eventId, seatIds },
    { 'idempotency-key': key },
    15_000,
  );
}

async function detail(txId: string): Promise<Detail> {
  return (await http<Detail>('GET', `${BOOKING}/v1/reservations/${txId}`)).json;
}

async function seatState(txId: string): Promise<{ state: string; fencingToken: string | null }> {
  const leader = await seatLockLeaderPort();
  return (
    await http<{ state: string; fencingToken: string | null }>('GET', `http://localhost:${leader}/internal/tx/${txId}`)
  ).json;
}

async function billState(txId: string): Promise<string> {
  const b = await billingPrimary();
  const r = await http<{ state: string }>('GET', `${b}/internal/tx/${txId}`).catch(() => null);
  if (r) return r.json.state;
  cachedPrimary = null; // quizá hubo failover: redescubrir y reintentar una vez
  return (await http<{ state: string }>('GET', `${await billingPrimary()}/internal/tx/${txId}`)).json.state;
}

async function seatsOf(eventId: string): Promise<{ seatId: string; status: string; txId: string | null }[]> {
  const leader = await seatLockLeaderPort();
  return (
    await http<{ seats: { seatId: string; status: string; txId: string | null }[] }>(
      'GET',
      `http://localhost:${leader}/v1/events/${eventId}/seats`,
    )
  ).json.seats;
}

/** Repite con la MISMA key hasta un estado terminal (lo que haría un cliente: idempotencia end-to-end). */
async function settle(
  key: string,
  eventId: string,
  seatIds: string[],
  timeoutMs = 30_000,
): Promise<{ status: number; txId: string | null; body: unknown }> {
  const { value } = await waitFor(
    `tx ${key} terminal`,
    async () => {
      const r = await reserve(key, eventId, seatIds).catch(() => null);
      if (!r || r.status === 202) return null;
      const txId = r.json.transactionId ?? /Reservation ([0-9a-f-]{36})/.exec(r.json.detail ?? '')?.[1] ?? null;
      return { status: r.status, txId, body: r.json };
    },
    timeoutMs,
    300,
  );
  return value;
}

async function runRecovery(): Promise<void> {
  await http('POST', `${BOOKING}/internal/recovery/run`, undefined, {
    'x-chaos-token': process.env.CHAOS_TOKEN ?? 'change-me',
  });
}

async function inParallel<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx] as T);
      }
    }),
  );
  return out;
}

async function main(): Promise<void> {
  await waitFor(
    'booking listo',
    async () => ((await tryHttp('GET', `${BOOKING}/health/ready`))?.status === 200 ? true : null),
    30_000,
  );

  // ── 1. 1000 concurrentes / 50 asientos ───────────────────────────────────
  const ev = `F5-${Date.now()}`;
  const seats = await seedEvent(ev, 5, 10_000);
  const N = Number(process.env.RESERVATIONS ?? 1000);
  const keys = Array.from({ length: N }, (_, i) => ({ key: randomUUID(), seat: seats[i % seats.length] as string }));
  console.log(`== ${N} reservas concurrentes sobre ${seats.length} asientos`);
  const t0 = performance.now();
  const lat: number[] = [];
  const res = await Promise.all(
    keys.map(async ({ key, seat }) => {
      const t = performance.now();
      const r = await reserve(key, ev, [seat]).catch((e: unknown) => ({
        status: 0,
        json: { code: (e as Error).name },
      }));
      lat.push(performance.now() - t);
      return { key, seat, status: r.status, code: r.json.code, txId: r.json.transactionId ?? null };
    }),
  );
  const wallMs = Math.round(performance.now() - t0);
  const byStatus: Record<string, number> = {};
  for (const r of res)
    byStatus[`${r.status}${r.code ? `:${r.code}` : ''}`] =
      (byStatus[`${r.status}${r.code ? `:${r.code}` : ''}`] ?? 0) + 1;
  lat.sort((a, b) => a - b);
  cp.evidence.burst = {
    wallMs,
    byStatus,
    p50: Math.round(lat[Math.floor(lat.length * 0.5)] ?? 0),
    p95: Math.round(lat[Math.floor(lat.length * 0.95)] ?? 0),
    p99: Math.round(lat[Math.floor(lat.length * 0.99)] ?? 0),
  };
  console.log('   ', JSON.stringify(cp.evidence.burst));

  // Cualquier 202/5xx se termina con reintentos idempotentes (mismo key), como haría el cliente.
  const pending = res.filter((r) => r.status !== 201 && !(r.status === 409 && r.code === 'SEATS_UNAVAILABLE'));
  await runRecovery();
  const settled = await inParallel(pending, 20, (p) => settle(p.key, ev, [p.seat]));
  pending.forEach((p, i) => {
    const s = settled[i];
    if (s) {
      p.status = s.status;
      p.code = (s.body as { code?: string }).code;
      p.txId = s.txId;
    }
  });
  const committed = res.filter((r) => r.status === 201);
  const rejected = res.filter((r) => r.status === 409 && r.code === 'SEATS_UNAVAILABLE');
  cp.check('SOLD-1', 'reservas COMMITTED sobre 50 asientos', committed.length, '== 50', committed.length === 50);
  cp.check(
    'SOLD-2',
    'rechazos 409 SEATS_UNAVAILABLE (tras reintentos idempotentes de los 5xx/202)',
    rejected.length,
    `== ${N - 50}`,
    rejected.length === N - 50,
  );

  // Auditoría cruzada de los tres servicios.
  const seatMap = await seatsOf(ev);
  const sold = seatMap.filter((s) => s.status === 'SOLD');
  const committedIds = new Set(committed.map((c) => c.txId));
  const soldByCommitted = sold.filter((s) => s.txId && committedIds.has(s.txId)).length;
  cp.check(
    'X-SEAT',
    'asientos SOLD en seat-lock, todos de transacciones COMMITTED',
    `${sold.length} (${soldByCommitted} de COMMITTED)`,
    '50 (50)',
    sold.length === 50 && soldByCommitted === 50,
  );
  const tokenMismatch = (
    await inParallel(committed, 10, async (c) => {
      const [d, s] = await Promise.all([detail(c.txId ?? ''), seatState(c.txId ?? '')]);
      return d.fencingToken === s.fencingToken && s.state === 'SOLD' ? 0 : 1;
    })
  ).reduce((a: number, b) => a + b, 0);
  cp.check(
    'X-TOKEN',
    'COMMITTED con lock SOLD y el MISMO fencing token (invariante 5)',
    tokenMismatch,
    '== 0 discrepancias',
    tokenMismatch === 0,
  );
  const billStates = await inParallel(res, 25, (r) => billState(r.txId ?? Coordinator.txIdFor(r.key)));
  const capturedNotCommitted = res.filter((r, i) => billStates[i] === 'CAPTURED' && r.status !== 201).length;
  const committedNotCaptured = res.filter((r, i) => r.status === 201 && billStates[i] !== 'CAPTURED').length;
  const heldLeft = billStates.filter((s) => s === 'HELD').length;
  cp.evidence.billing = { capturedNotCommitted, committedNotCaptured, heldLeft, states: countOf(billStates) };
  cp.check(
    'X-BILL',
    'cobros: COMMITTED ⇔ CAPTURED (0 cobros sin asiento, 0 asientos sin cobro)',
    `${capturedNotCommitted}/${committedNotCaptured}`,
    '0/0',
    capturedNotCommitted === 0 && committedNotCaptured === 0,
  );
  cp.check('X-HOLD', 'holds colgados de transacciones abortadas', heldLeft, '== 0', heldLeft === 0);
  const leader = await seatLockLeaderPort();
  const inv = (await http<{ violations: number }>('GET', `http://localhost:${leader}/v1/audit/invariants`)).json;
  cp.check('INV', 'violaciones de invariantes de seat-lock', inv.violations, '== 0', inv.violations === 0);

  // ── Evento auxiliar para los escenarios de fallo ────────────────────────
  const evF = `F5F-${Date.now()}`;
  const fSeats = await seedEvent(evF, 3, 5_000);
  const bp = await billingPrimary();

  // ── 2. Fallo en prepare ──────────────────────────────────────────────────
  const clearAuth = await injectFault(cp, bp, {
    mode: 'error',
    ratio: 1,
    status: 500,
    routes: ['/v1/authorizations'],
    ttlMs: 10_000,
  });
  const kP = randomUUID();
  const rP = await reserve(kP, evF, [fSeats[0] as string]);
  await clearAuth();
  const txP = /Reservation ([0-9a-f-]{36})/.exec(rP.json.detail ?? '')?.[1] ?? '';
  const dP = await detail(txP);
  const sP = (await seatsOf(evF)).find((s) => s.seatId === fSeats[0]);
  cp.evidence.prepareFailure = {
    response: rP.json,
    state: dP.state,
    reason: dP.reason,
    seat: sP,
    billing: await billState(txP),
  };
  cp.check(
    'PREP',
    'billing 500 en prepare ⇒ ABORTED, asiento libre, 0 cobros',
    `${rP.status} ${dP.state} seat=${sP?.status} bill=${await billState(txP)}`,
    '503 ABORTED seat=AVAILABLE bill=UNKNOWN_TX',
    rP.status === 503 &&
      dP.state === 'ABORTED' &&
      sP?.status === 'AVAILABLE' &&
      (await billState(txP)) === 'UNKNOWN_TX',
  );

  // ── 3. Fallo transitorio en commit ───────────────────────────────────────
  const clearCap = await injectFault(cp, bp, {
    mode: 'error',
    ratio: 1,
    status: 503,
    routes: ['/v1/authorizations/*/capture'],
    ttlMs: 3000,
  });
  const kC = randomUUID();
  const rC = await reserve(kC, evF, [fSeats[1] as string]);
  const tC = performance.now();
  const final = await settle(kC, evF, [fSeats[1] as string], 20_000);
  await clearCap();
  const dC = await detail(rC.json.transactionId ?? '');
  cp.evidence.commitTransient = {
    first: rC.status,
    firstState: rC.json.status,
    final: final.status,
    ms: Math.round(performance.now() - tC),
    phases: dC.phases.map((p) => `${p.phase}:${p.participant}:${p.outcome}`),
  };
  cp.check(
    'COMMIT-T',
    'capture 503 ⇒ 202 COMMITTING; el recovery completa (201) sin doble cobro',
    `${rC.status}/${rC.json.status} → ${final.status} ${dC.state}, bill=${await billState(dC.transactionId)}`,
    '202/COMMITTING → 201 COMMITTED, bill=CAPTURED',
    rC.status === 202 &&
      final.status === 201 &&
      dC.state === 'COMMITTED' &&
      (await billState(dC.transactionId)) === 'CAPTURED',
  );

  // ── 4. Lease vencido ⇒ compensación ──────────────────────────────────────
  const clears = await Promise.all(
    SEATLOCK.map((u) =>
      injectFault(cp, u, {
        mode: 'error',
        ratio: 1,
        status: 503,
        routes: ['/v1/locks/*/confirm', '/v1/locks/*/renew'],
        ttlMs: 14_000,
      }),
    ),
  );
  const kX = randomUUID();
  const rX = await reserve(kX, evF, [fSeats[2] as string]);
  console.log(`== lease del asiento vencerá (TTL 10 s) con confirm/renew fallando 14 s…`);
  const fx = await settle(kX, evF, [fSeats[2] as string], 40_000);
  for (const c of clears) await c();
  const dX = await detail(rX.json.transactionId ?? '');
  const sX = (await seatsOf(evF)).find((s) => s.seatId === fSeats[2]);
  const bX = await billState(dX.transactionId);
  cp.evidence.compensation = {
    first: rX.status,
    final: fx.status,
    state: dX.state,
    reason: dX.reason,
    seat: sX,
    billing: bX,
    phases: dX.phases.map((p) => `${p.phase}:${p.participant}:${p.outcome}`),
  };
  cp.check(
    'SAGA',
    'lease vencido antes del commit ⇒ COMPENSATED: asiento libre y cobro reembolsado',
    `${dX.state} seat=${sX?.status} bill=${bX}`,
    'COMPENSATED seat=AVAILABLE bill=REFUNDED|VOIDED',
    dX.state === 'COMPENSATED' && sX?.status === 'AVAILABLE' && (bX === 'REFUNDED' || bX === 'VOIDED'),
  );

  // ── 5. Crash del coordinador ─────────────────────────────────────────────
  const evC = `F5C-${Date.now()}`;
  const cSeats = await seedEvent(evC, 2, 5_000);
  const bp2 = await billingPrimary();
  const clearLat = await injectFault(cp, bp2, {
    mode: 'latency',
    ratio: 1,
    latencyMs: 1200,
    routes: ['/v1/authorizations'],
    ttlMs: 8000,
  });
  const crashKeys = cSeats.map((s) => ({ key: randomUUID(), seat: s }));
  const inflight = crashKeys.map((k) => reserve(k.key, evC, [k.seat]).catch(() => null));
  await delay(400);
  console.log('== docker kill skylock-booking (con 20 reservas en PREPARING)');
  docker('kill', 'skylock-booking');
  cp.onRollback(() => {
    if (docker('inspect', '-f', '{{.State.Running}}', 'skylock-booking') !== 'true') docker('start', 'skylock-booking');
  });
  await Promise.all(inflight);
  await clearLat();
  docker('start', 'skylock-booking');
  await waitFor(
    'booking de vuelta',
    async () => ((await tryHttp('GET', `${BOOKING}/health/ready`))?.status === 200 ? true : null),
    30_000,
    200,
  );
  const tR = performance.now();
  const outcomes = await inParallel(crashKeys, 10, (k) => settle(k.key, evC, [k.seat], 30_000));
  const recoverMs = Math.round(performance.now() - tR);
  const details = await inParallel(outcomes, 10, (o) => detail(o.txId ?? ''));
  const seatMapC = await seatsOf(evC);
  let incoherent = 0;
  const presumed = details.filter((d) => d.reason === 'PRESUMED_ABORT').length;
  for (const d of details) {
    const seat = seatMapC.find((s) => s.seatId === d.seatIds[0]);
    const bill = await billState(d.transactionId);
    const ok =
      d.state === 'COMMITTED'
        ? seat?.status === 'SOLD' && seat.txId === d.transactionId && bill === 'CAPTURED'
        : seat?.txId !== d.transactionId && bill !== 'CAPTURED' && bill !== 'HELD';
    if (!ok) incoherent++;
  }
  cp.evidence.crash = { recoverMs, states: countOf(details.map((d) => d.state)), presumedAbort: presumed };
  cp.check(
    'CRASH-1',
    'tras el kill, todas las transacciones llegan a estado terminal',
    countOf(details.map((d) => d.state)),
    'solo COMMITTED/ABORTED',
    details.every((d) => d.state === 'COMMITTED' || d.state === 'ABORTED'),
  );
  cp.check(
    'CRASH-2',
    'cada transacción es coherente en los 3 servicios (asiento ⇔ cobro)',
    incoherent,
    '== 0 incoherentes',
    incoherent === 0,
  );
  cp.check(
    'CRASH-3',
    'el recovery aplicó abort presunto a lo que quedó antes del commit point',
    presumed,
    '> 0',
    presumed > 0,
  );

  const summary = (
    await http<{ byState: Record<string, number>; nonTerminalOlderThan30s: number }>(
      'GET',
      `${BOOKING}/v1/audit/summary`,
    )
  ).json;
  cp.evidence.summary = summary;
  const metrics = String((await http<string>('GET', `${BOOKING}/metrics`)).json);
  const indoubt = Number(/^booking_indoubt_total\{[^}]*\} (\d+)/m.exec(metrics)?.[1] ?? 0);
  cp.check(
    'FINAL',
    'sin transacciones no terminales viejas ni in-doubt',
    `${summary.nonTerminalOlderThan30s} / ${indoubt}`,
    '0 / 0',
    summary.nonTerminalOlderThan30s === 0 && indoubt === 0,
  );
}

function countOf(xs: string[]): string {
  const c: Record<string, number> = {};
  for (const x of xs) c[x] = (c[x] ?? 0) + 1;
  return Object.entries(c)
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');
}

void cp.run(main);
