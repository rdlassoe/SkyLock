/**
 * `pnpm demo` — guion ejecutable de la exposición (§12), < 3 min, contra el stack real:
 *   1. Siembra un evento propio (150 asientos) y espera a que su precio converja (gossip).
 *   2. Lanza 200 reservas CONCURRENTES sobre 100 asientos (2 compradores por asiento) vía edge.
 *   3. Con tráfico de fondo, mata (docker kill) al líder de seat-lock.
 *   4. Muestra la elección (nuevo líder, término) y cuándo vuelven las reservas.
 *   5. Detiene (docker stop) el primario de billing.
 *   6. Muestra el failover del controller (RTO desglosado) y cuándo vuelven las reservas.
 *   7. Restaura los nodos, comprueba los invariantes y resume PASS/FAIL.
 * Uso: npx tsx scripts/demo.ts → artifacts/demo/checkpoint-<ts>.json
 *      DEMO_PAUSE_MS=8000 para pausar entre actos al narrar en vivo.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Checkpoint, docker, dockerAsync, http, tryHttp, waitFor } from './lib/harness.js';
import { seedEvent } from './lib/seed.js';

const EDGE = process.env.EDGE_URL ?? 'http://localhost:8080';
const CHAOS = 'http://localhost:7500';
const BOOKING = 'http://localhost:7300';
const SEATLOCK: Record<number, { port: number; container: string }> = {
  1: { port: 7001, container: 'skylock-seatlock-1' },
  2: { port: 7002, container: 'skylock-seatlock-2' },
  3: { port: 7003, container: 'skylock-seatlock-3' },
};
const BILLING: Record<number, { port: number; container: string }> = {
  1: { port: 7401, container: 'skylock-billing-primary' },
  2: { port: 7402, container: 'skylock-billing-passive' },
};

const cp = new Checkpoint('demo');
const t0 = performance.now();
const say = (msg: string): void =>
  console.log(`\n[${((performance.now() - t0) / 1000).toFixed(1).padStart(5)} s] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Pausa entre actos para narrar en vivo (`DEMO_PAUSE_MS=8000 pnpm demo`); 0 por defecto. */
const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? 0);
const pause = () => (PAUSE_MS > 0 ? sleep(PAUSE_MS) : Promise.resolve());

const tokens: string[] = [];
async function token(i: number): Promise<string> {
  // Un usuario demo distinto cada 8 reservas: respeta el rate limit por usuario (20 rps, ráfaga 40).
  const k = Math.floor(i / 8);
  while (tokens.length <= k)
    tokens.push((await http<{ token: string }>('POST', `${EDGE}/v1/auth/demo-token`)).json.token);
  return tokens[k] as string;
}

async function reserve(
  eventId: string,
  seat: string,
  i: number,
): Promise<{ status: number; code: string | null; at: number; startedAt: number }> {
  const startedAt = performance.now();
  try {
    const r = await http<{ code?: string }>(
      'POST',
      `${EDGE}/v1/reservations`,
      { eventId, seatIds: [seat] },
      { authorization: `Bearer ${await token(i)}`, 'idempotency-key': randomUUID() },
      10_000,
    );
    return { status: r.status, code: r.json.code ?? null, at: performance.now(), startedAt };
  } catch {
    return { status: 0, code: 'NETWORK', at: performance.now(), startedAt };
  }
}

/**
 * Cliente "bien educado" para la ráfaga: ante 503 BACKPRESSURE (control de admisión, R-23) o 504
 * (resultado desconocido) reintenta tras `Retry-After` con la MISMA Idempotency-Key, hasta obtener una
 * respuesta definitiva (201/409). Así se comporta un cliente real frente a un sistema que desprende
 * carga, y la ráfaga entra escalonada en lugar de saturar booking (hallazgo de la CI, ejecución #5:
 * sin reintentos, 183 × 504 con los 100 asientos vendidos).
 */
async function reserveUntilDefinitive(
  eventId: string,
  seat: string,
  i: number,
): Promise<{ status: number; code: string | null; at: number; startedAt: number; retries: number }> {
  const startedAt = performance.now();
  const key = randomUUID();
  let retries = 0;
  for (;;) {
    let status = 0;
    let code: string | null = 'NETWORK';
    let retryAfterMs = 300;
    try {
      const r = await http<{ code?: string; retryAfterMs?: number | null }>(
        'POST',
        `${EDGE}/v1/reservations`,
        { eventId, seatIds: [seat] },
        { authorization: `Bearer ${await token(i)}`, 'idempotency-key': key },
        10_000,
      );
      status = r.status;
      code = r.json?.code ?? null;
      retryAfterMs = r.json?.retryAfterMs ?? Number(r.headers.get('retry-after') ?? 0.3) * 1000;
    } catch {
      // red: se reintenta igual (misma clave ⇒ sin duplicados)
    }
    const transient = status === 0 || status === 503 || status === 504 || code === 'IDEMPOTENCY_IN_PROGRESS';
    if (!transient || performance.now() - startedAt > 20_000)
      return { status, code, at: performance.now(), startedAt, retries };
    retries++;
    await delay(Math.max(50, retryAfterMs) * (0.5 + Math.random()));
  }
}

async function seatLeader(): Promise<{ id: number; term: number } | null> {
  const states = await Promise.all(
    Object.entries(SEATLOCK).map(([id, n]) =>
      tryHttp<{ role: string; term: number; leaderId: number | null }>(
        'GET',
        `http://localhost:${n.port}/v1/cluster/state`,
      ).then((r) => ({ id: Number(id), s: r?.json ?? null })),
    ),
  );
  const live = states.filter((x) => x.s !== null);
  const leaders = live.filter((x) => x.s?.role === 'LEADER');
  if (leaders.length !== 1) return null;
  const l = leaders[0] as { id: number; s: { term: number } };
  return live.every((x) => x.id === l.id || x.s?.leaderId === l.id) ? { id: l.id, term: l.s.term } : null;
}

async function billingPrimary(): Promise<{ id: number; epoch: number } | null> {
  for (const [id, n] of Object.entries(BILLING)) {
    const r = await tryHttp<{ role: string; epoch: number }>('GET', `http://localhost:${n.port}/v1/replication/state`);
    if (r?.json.role === 'PRIMARY') return { id: Number(id), epoch: r.json.epoch };
  }
  return null;
}

/** Tráfico de fondo: una reserva cada `gapMs` sobre los asientos libres que queden. */
function background(eventId: string, seats: string[], gapMs: number) {
  const out: Awaited<ReturnType<typeof reserve>>[] = [];
  let stop = false;
  const done = (async () => {
    const inflight: Promise<void>[] = [];
    let i = 1000;
    for (const seat of seats) {
      if (stop) break;
      inflight.push(reserve(eventId, seat, i++).then((r) => void out.push(r)));
      await sleep(gapMs);
    }
    await Promise.all(inflight);
  })();
  return {
    out,
    firstOkStartedAfter: (t: number) =>
      out.filter((r) => r.status === 201 && r.startedAt >= t).sort((a, b) => a.at - b.at)[0] ?? null,
    stop: async () => {
      stop = true;
      await done;
    },
  };
}

async function main(): Promise<void> {
  // 1. Evento.
  const eventId = `demo-${Date.now()}`;
  say(`1/7 Sembrando ${eventId}: 150 asientos (zona A 10×10 para la ráfaga, zona B 5×10 para el tráfico de fondo)`);
  const seed = await seedEvent(eventId, 'Demo en vivo', [
    { zone: 'A', rows: 10, seatsPerRow: 10, basePriceCents: 10_000 },
    { zone: 'B', rows: 5, seatsPerRow: 10, basePriceCents: 8_000 },
  ]);
  // El edge lee el mapa de un seguidor: justo tras sembrar puede no haber aplicado aún el evento
  // (404). Se espera a que el mapa completo sea legible (hallazgo de la CI, ejecución #2).
  const { value: map } = await waitFor(
    'mapa del evento legible en las réplicas',
    async () => {
      const r = await http<{ seats?: { seatId: string; zone: string }[] }>('GET', `${EDGE}/v1/events/${eventId}/seats`);
      return r.status === 200 && Array.isArray(r.json?.seats) && r.json.seats.length === 150 ? r.json.seats : null;
    },
    10_000,
    100,
  );
  const zoneA = map.filter((s) => s.zone === 'A').map((s) => s.seatId);
  const zoneB = map.filter((s) => s.zone === 'B').map((s) => s.seatId);
  console.log(`   ${seed.seats} asientos; precio convergido en las 3 réplicas de pricing en ${seed.convergeMs} ms`);
  cp.evidence.seed = seed;

  // 2. Ráfaga concurrente.
  say('2/7 200 reservas concurrentes sobre 100 asientos (2 compradores por asiento)');
  for (let i = 0; i < 25; i++) await token(i * 8); // tokens antes de la ráfaga
  const tb = performance.now();
  const burst = await Promise.all(
    Array.from({ length: 200 }, (_, i) => reserveUntilDefinitive(eventId, zoneA[i % 100] as string, i)),
  );
  const retried = burst.reduce((n, r) => n + r.retries, 0);
  const burstMs = Math.round(performance.now() - tb);
  const by: Record<string, number> = {};
  for (const r of burst)
    by[`${r.status}${r.code ? `:${r.code}` : ''}`] = (by[`${r.status}${r.code ? `:${r.code}` : ''}`] ?? 0) + 1;
  const won = burst.filter((r) => r.status === 201).length;
  const { value: soldA } = await waitFor(
    'mapa estable tras la ráfaga',
    async () => {
      const m = (
        await http<{ seats?: { zone: string; status: string }[] }>('GET', `${EDGE}/v1/events/${eventId}/seats`)
      ).json?.seats;
      if (!Array.isArray(m)) return null;
      const locked = m.filter((s) => s.zone === 'A' && s.status === 'LOCKED').length;
      return locked === 0 ? m.filter((s) => s.zone === 'A' && s.status === 'SOLD').length : null;
    },
    20_000,
    200,
  );
  console.log(
    `   ${burstMs} ms · respuestas finales ${JSON.stringify(by)} · ${retried} reintentos tras 503/504 (misma Idempotency-Key)`,
  );
  console.log(`   201 = ${won} · asientos SOLD en zona A = ${soldA} (capacidad 100)`);
  cp.evidence.burst = { ms: burstMs, statuses: by, won, soldA };
  cp.check(
    'BURST',
    '201 == asientos vendidos y ≤ capacidad (0 sobreventa)',
    `${won} vs ${soldA}`,
    'iguales y ≤ 100',
    won === soldA && soldA <= 100,
  );

  // 3–4. Líder de seat-lock.
  await pause();
  const bg = background(eventId, zoneB, PAUSE_MS > 0 ? 600 : 220);
  await sleep(1500);
  const before = await seatLeader();
  if (!before) throw new Error('no hay líder de seat-lock acordado');
  const victim = SEATLOCK[before.id]?.container as string;
  say(`3/7 Matando al líder de seat-lock: ${victim} (nodo ${before.id}, término ${before.term}) con tráfico de fondo`);
  const tKill = performance.now();
  docker('kill', victim);
  const restoreSeat = cp.onRollback(() => void docker('start', victim));
  const { value: after, ms: electionMs } = await waitFor(
    'nuevo líder',
    async () => {
      const l = await seatLeader();
      return l && l.id !== before.id && l.term > before.term ? l : null;
    },
    15_000,
    50,
  );
  say(`4/7 Elección Bully + quórum: nuevo líder nodo ${after.id}, término ${after.term}, en ${electionMs} ms`);
  const { ms: seatWritesMs } = await waitFor(
    'primera reserva tras el kill',
    async () => bg.firstOkStartedAfter(tKill),
    15_000,
    50,
  ).catch(() => ({ ms: Number.NaN }));
  const firstSeat = bg.firstOkStartedAfter(tKill);
  const seatRecovery = firstSeat ? Math.round(firstSeat.at - tKill) : Number.NaN;
  console.log(`   primera reserva confirmada iniciada tras el kill: ${seatRecovery} ms después del kill`);
  cp.evidence.seatLock = { before, after, electionMs, writesRecoveredMs: seatRecovery, waitedMs: seatWritesMs };
  cp.check(
    'ELECTION',
    'RTO de elección del líder de seat-lock (RNF-04)',
    `${electionMs} ms`,
    '< 5000 ms',
    electionMs < 5000,
  );
  cp.check(
    'SEAT-WRITES',
    'escrituras recuperadas tras matar al líder (RNF-04)',
    `${seatRecovery} ms`,
    '< 8000 ms',
    seatRecovery < 8000,
  );

  // 5–6. Billing.
  await pause();
  const bp = await billingPrimary();
  if (!bp) throw new Error('no hay primario de billing');
  const bVictim = BILLING[bp.id]?.container as string;
  say(`5/7 Deteniendo el primario de billing: ${bVictim} (nodo ${bp.id}, epoch ${bp.epoch})`);
  const tStop = performance.now();
  const stopped = dockerAsync('stop', bVictim); // async: el tráfico de fondo sigue midiéndose
  const restoreBilling = cp.onRollback(() => void docker('start', bVictim));
  const { value: np } = await waitFor(
    'nuevo primario de billing',
    async () => {
      const p = await billingPrimary();
      return p && p.id !== bp.id ? p : null;
    },
    15_000,
    50,
  );
  // El controller publica su informe al terminar de mover el alias, un instante DESPUÉS de que el
  // nuevo primario ya responda: se espera el informe de ESTE failover (mismo epoch). Hallazgo de la
  // CI (ejecución #3): sin esperar se leía el informe vacío y FAILOVER salía "n/d".
  type FailoverReport = { totalMs: number; detectMs: number; promoteMs: number; aliasMs: number; epoch: number };
  const fo = await waitFor(
    'informe del failover en el controller',
    async () => {
      const r = await http<{ lastFailover: FailoverReport | null }>('GET', `${CHAOS}/v1/failover/state`);
      const f = r.status === 200 ? r.json?.lastFailover : null;
      return f && f.epoch >= np.epoch ? f : null;
    },
    10_000,
    50,
  )
    .then((x) => x.value)
    .catch(() => null);
  say(
    `6/7 Failover de billing: nodo ${np.id} PRIMARY con epoch ${np.epoch}; controller: detección ${fo?.detectMs} ms + promoción ${fo?.promoteMs} ms + alias ${fo?.aliasMs} ms = ${fo?.totalMs} ms`,
  );
  await waitFor('primera reserva tras el failover', async () => bg.firstOkStartedAfter(tStop), 15_000, 50).catch(
    () => null,
  );
  const firstBill = bg.firstOkStartedAfter(tStop);
  const billRecovery = firstBill ? Math.round(firstBill.at - tStop) : Number.NaN;
  console.log(`   primera reserva confirmada iniciada tras el stop: ${billRecovery} ms después`);
  await bg.stop();
  await stopped;
  cp.evidence.billing = { before: bp, after: np, failover: fo, writesRecoveredMs: billRecovery };
  cp.check(
    'FAILOVER',
    'RTO del failover de billing (RNF-06)',
    `${fo?.totalMs ?? 'n/d'} ms`,
    '< 5000 ms',
    (fo?.totalMs ?? Infinity) < 5000 && np.epoch > bp.epoch,
  );
  cp.check(
    'BILL-WRITES',
    'reservas recuperadas tras el failover de billing',
    `${billRecovery} ms`,
    '< 8000 ms',
    billRecovery < 8000,
  );
  const bgBy: Record<string, number> = {};
  for (const r of bg.out) bgBy[String(r.status)] = (bgBy[String(r.status)] ?? 0) + 1;
  cp.evidence.background = bgBy;
  console.log(`   tráfico de fondo: ${JSON.stringify(bgBy)}`);

  // 7. Restauración + invariantes.
  await pause();
  say('7/7 Restaurando nodos y verificando invariantes');
  docker('start', victim);
  restoreSeat();
  docker('start', bVictim);
  restoreBilling();
  const { ms: rejoinMs } = await waitFor(
    'clúster sano (3 réplicas seat-lock con líder, billing primario + pasivo)',
    async () => {
      const sl = await Promise.all(
        Object.values(SEATLOCK).map((n) =>
          tryHttp<{ role: string }>('GET', `http://localhost:${n.port}/v1/cluster/state`),
        ),
      );
      const bl = await Promise.all(
        Object.values(BILLING).map((n) =>
          tryHttp<{ role: string }>('GET', `http://localhost:${n.port}/v1/replication/state`),
        ),
      );
      const roles = bl.map((r) => r?.json.role).sort();
      return sl.every((r) => r?.status === 200) &&
        (await seatLeader()) &&
        roles[0] === 'PASSIVE' &&
        roles[1] === 'PRIMARY'
        ? true
        : null;
    },
    40_000,
    250,
  );
  console.log(`   nodos de vuelta en ${rejoinMs} ms (el viejo primario de billing vuelve como PASSIVE)`);
  const inv = await Promise.all(
    Object.values(SEATLOCK).map((n) =>
      tryHttp<{ violations: number }>('GET', `http://localhost:${n.port}/v1/audit/invariants`, undefined, 1500),
    ),
  );
  const seatViol = inv.reduce((s, r) => s + (r?.json.violations ?? 0), 0);
  // Tras el failover el recovery de booking puede tardar unos segundos en cerrar las transacciones
  // que quedaron a medias (COMMITTING): se espera a que el estado converja (hasta 15 s) antes de
  // comparar, y se registra cuánto tardó. Si no converge, la comparación falla con los últimos datos.
  // Durante la recuperación las auditorías pueden responder 503 o fallar (billing cambiando de
  // primario, booking cerrando transacciones): eso es "aún no convergido", no un error de la demo
  // (hallazgo de la CI, ejecución #2: el script se caía al leer un cuerpo de error).
  const snapshot = async () => {
    try {
      const prim = await billingPrimary();
      const ledgerRes = await http<{
        capturedCents: number;
        transactionsCents: number;
        receiptsCents: number;
        duplicateTxIds: number;
        capturedTxIds: string[];
      }>('GET', `http://localhost:${BILLING[prim?.id ?? 1]?.port}/v1/audit/ledger`, undefined, {}, 5000);
      const summaryRes = await http<{ committed: { txId: string }[] }>(
        'GET',
        `${BOOKING}/v1/audit/summary?eventId=${eventId}`,
      );
      const seatsRes = await http<{ seats: { status: string }[] }>('GET', `${EDGE}/v1/events/${eventId}/seats`);
      const ledger = ledgerRes.json;
      const committed = summaryRes.json?.committed;
      const seats = seatsRes.json?.seats;
      if (ledgerRes.status !== 200 || !Array.isArray(ledger?.capturedTxIds)) return null;
      if (summaryRes.status !== 200 || !Array.isArray(committed)) return null;
      if (seatsRes.status !== 200 || !Array.isArray(seats)) return null;
      const captured = new Set(ledger.capturedTxIds);
      const notCaptured = committed.filter((c) => !captured.has(c.txId)).length;
      const soldAll = seats.filter((s) => s.status === 'SOLD').length;
      return { ledger, committed, notCaptured, soldAll };
    } catch {
      return null;
    }
  };
  const tSettle = performance.now();
  let last: Awaited<ReturnType<typeof snapshot>> = null;
  const settled = await waitFor(
    '2PC convergido (COMMITTED = SOLD, todo cobrado)',
    async () => {
      const x = await snapshot();
      if (x) last = x;
      return x && x.committed.length === x.soldAll && x.notCaptured === 0 ? x : null;
    },
    15_000,
    500,
  ).catch(() => null);
  const final = settled?.value ?? last;
  if (!final) throw new Error('auditorías de billing/booking/seat-lock inaccesibles durante 15 s');
  const { ledger, committed, notCaptured, soldAll } = final;
  const settleMs = Math.round(performance.now() - tSettle);
  console.log(
    settled
      ? `   2PC convergido en ${settleMs} ms (recovery de transacciones a medias tras el failover)`
      : `   2PC SIN converger tras ${settleMs} ms: se compara el último estado leído`,
  );
  cp.evidence.invariants = {
    seatViol,
    ledger: { ...ledger, capturedTxIds: ledger.capturedTxIds.length },
    committed: committed.length,
    soldAll,
    notCaptured,
    settleMs,
  };
  cp.check('INV-SEATS', 'violaciones de invariantes en seat-lock', seatViol, '0', seatViol === 0);
  cp.check(
    'INV-LEDGER',
    'Σ capturado = Σ transacciones = Σ recibos, 0 duplicados',
    `${ledger.capturedCents === ledger.transactionsCents && ledger.transactionsCents === ledger.receiptsCents} · dup ${ledger.duplicateTxIds}`,
    'true · dup 0',
    ledger.capturedCents === ledger.transactionsCents &&
      ledger.transactionsCents === ledger.receiptsCents &&
      ledger.duplicateTxIds === 0,
  );
  cp.check(
    'INV-2PC',
    'COMMITTED del evento = asientos SOLD, todos cobrados',
    `${committed.length} COMMITTED · ${soldAll} SOLD · ${notCaptured} sin cobro`,
    'iguales · 0',
    committed.length === soldAll && notCaptured === 0,
  );
  say(`Demo terminada en ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

void cp.run(main);
