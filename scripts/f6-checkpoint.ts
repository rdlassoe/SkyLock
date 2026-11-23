/**
 * Checkpoint F6 (edge-proxy) contra el stack real, todo a través de http://localhost:8080:
 *   1. Auth JWT y RF-EDGE-08 (POST sin Idempotency-Key no llega a booking).
 *   2. RNF-08: 30 % de errores en booking ⇒ éxito ≥ 95 %, amplificación < 1.5× — A/B con budget 0.1.
 *   3. Circuit breaker visible en métricas con una réplica de pricing al 100 % de errores.
 *   4. Toxiproxy: latencia 3 s en una réplica + corte total de otra ⇒ p95 < 1 s y outlier ejection.
 *   5. Todas las réplicas de pricing caídas ⇒ precio desde la caché del edge (stale: true).
 *   6. Rate limit por usuario ⇒ 429 con Retry-After.
 *   7. Tormenta de reintentos (booking 100 % 503) ⇒ amplificación acotada y circuito abierto.
 *   8. SSE agregado: un tx_phase de booking llega por /v1/stream.
 * Uso: npx tsx scripts/f6-checkpoint.ts → artifacts/f6/checkpoint-<ts>.json
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { signJwt } from '../packages/shared/src/security.js';
import {
  ADMIN_TOKEN,
  Checkpoint,
  addToxic,
  http,
  injectFault,
  metricSum,
  seatLockLeaderPort,
  setProxy,
  tryHttp,
  waitFor,
} from './lib/harness.js';

const EDGE = 'http://localhost:8080';
const BOOKING = 'http://localhost:7300';
const PRICING = ['http://localhost:7201', 'http://localhost:7202', 'http://localhost:7203'];
const JWT_SECRET = process.env.JWT_SECRET ?? 'change-me-jwt-secret-at-least-32-chars';
const cp = new Checkpoint('F6');

const token = (sub: string): string => signJwt({ sub }, JWT_SECRET);
const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0);
};

async function seed(eventId: string, rows: number): Promise<string[]> {
  const sl = await seatLockLeaderPort();
  await http(
    'POST',
    `http://localhost:${sl}/v1/events`,
    { eventId, name: eventId, zones: [{ zone: 'A', rows, seatsPerRow: 10 }] },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  await http(
    'POST',
    `${PRICING[0]}/v1/pricing/${eventId}/rebase`,
    { zone: 'A', basePrice: 10_000 },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  await waitFor(
    'precio replicado',
    async () =>
      (await Promise.all(PRICING.map((p) => tryHttp('GET', `${p}/v1/pricing/${eventId}`)))).every(
        (r) => r?.status === 200,
      )
        ? true
        : null,
    10_000,
  );
  const seats = (
    await http<{ seats: { seatId: string }[] }>('GET', `http://localhost:${sl}/v1/events/${eventId}/seats`)
  ).json.seats;
  return seats.map((s) => s.seatId);
}

const bookingPosts = () =>
  metricSum(
    BOOKING,
    'http_requests_total',
    (l) => l.includes('method="POST"') && l.includes('route="/v1/reservations"'),
  );

function reserve(user: string, eventId: string, seatIds: string[], key = randomUUID()) {
  return http<{ code?: string; transactionId?: string }>(
    'POST',
    `${EDGE}/v1/reservations`,
    { eventId, seatIds },
    { authorization: `Bearer ${token(user)}`, 'idempotency-key': key },
    10_000,
  );
}

/** Lanza `n` reservas (un asiento cada una, usuarios distintos) con concurrencia `c`. */
async function burst(
  eventId: string,
  seats: string[],
  c: number,
): Promise<{ ok: number; statuses: Record<string, number>; amplification: number; lat: number[] }> {
  const before = await bookingPosts();
  const statuses: Record<string, number> = {};
  const lat: number[] = [];
  let ok = 0;
  let i = 0;
  await Promise.all(
    Array.from({ length: c }, async () => {
      while (i < seats.length) {
        const idx = i++;
        const t = performance.now();
        const r = await reserve(`user-${idx}`, eventId, [seats[idx] as string]).catch(() => ({
          status: 0,
          json: { code: 'CLIENT_TIMEOUT' },
        }));
        lat.push(performance.now() - t);
        const k = `${r.status}${r.json.code ? `:${r.json.code}` : ''}`;
        statuses[k] = (statuses[k] ?? 0) + 1;
        if (r.status === 201) ok++;
      }
    }),
  );
  return { ok, statuses, amplification: ((await bookingPosts()) - before) / seats.length, lat };
}

function restartEdge(budget: string): void {
  execFileSync('docker', ['compose', 'up', '-d', '--wait', 'edge-proxy'], {
    env: { ...process.env, RETRY_BUDGET_RATIO: budget },
    stdio: 'ignore',
  });
}

async function edgeUp(): Promise<void> {
  await waitFor(
    'edge listo',
    async () => ((await tryHttp('GET', `${EDGE}/health/ready`))?.status === 200 ? true : null),
    30_000,
    200,
  );
  await delay(2500); // al menos una ronda de health checks
}

async function main(): Promise<void> {
  await edgeUp();
  const ev = `F6-${Date.now()}`;
  const seats = await seed(ev, 70);

  // ── 1. Auth + RF-EDGE-08 ─────────────────────────────────────────────────
  const before = await bookingPosts();
  const noTok = await http<{ code: string }>(
    'POST',
    `${EDGE}/v1/reservations`,
    { eventId: ev, seatIds: [seats[0]] },
    { 'idempotency-key': randomUUID() },
  );
  const badTok = await http<{ code: string }>(
    'POST',
    `${EDGE}/v1/reservations`,
    { eventId: ev, seatIds: [seats[0]] },
    {
      authorization: `Bearer ${signJwt({ sub: 'x' }, 'wrong-secret-wrong-secret-wrong-secret')}`,
      'idempotency-key': randomUUID(),
    },
  );
  const noKey = await http<{ code: string }>(
    'POST',
    `${EDGE}/v1/reservations`,
    { eventId: ev, seatIds: [seats[0]] },
    { authorization: `Bearer ${token('u-auth')}` },
  );
  const forwarded = (await bookingPosts()) - before;
  cp.check(
    'AUTH',
    'sin token 401, firma inválida 401, sin Idempotency-Key 400; nada llega a booking',
    `${noTok.status}/${badTok.status}/${noKey.status}, reenviadas=${forwarded}`,
    '401/401/400, reenviadas=0',
    noTok.status === 401 && badTok.status === 401 && noKey.status === 400 && forwarded === 0,
  );

  // ── 2. RNF-08 con A/B del retry budget ───────────────────────────────────
  // Precondición (hallazgo de la regresión final): F5 mata booking justo antes y el circuito del edge
  // puede seguir abierto (316/316 fallos en la ventana) ⇒ la ráfaga mediría el estado heredado, no
  // el retry budget. Se espera a que esté cerrado; open→half_open solo ocurre con una petición, así
  // que se envían sondas sobre asientos reservados para ello (695..699).
  const tPre = performance.now();
  let probe = 695;
  await waitFor(
    'circuito de booking cerrado antes de RNF-08',
    async () => {
      const ups = (
        await http<{ upstreams: { upstream: string; circuit: string; ejected: boolean }[] }>(
          'GET',
          `${EDGE}/v1/edge/upstreams`,
        )
      ).json.upstreams;
      const b = ups.find((u) => u.upstream === 'booking');
      if (b && b.circuit === 'closed' && !b.ejected) return true;
      if (probe < 700) await reserve('u-probe', ev, [seats[probe++] as string]).catch(() => null);
      await delay(1000);
      return null;
    },
    30_000,
    100,
  );
  cp.evidence.preconditionMs = Math.round(performance.now() - tPre);
  const bookingFault = await injectFault(cp, BOOKING, {
    mode: 'error',
    ratio: 0.3,
    status: 503,
    routes: ['/v1/reservations'],
    ttlMs: 110_000,
  });
  // Evidencia de diagnóstico: fallos activos en booking y estado del circuito antes de la ráfaga.
  cp.evidence.preRnf08 = {
    bookingFaults: (
      await http('GET', `${BOOKING}/internal/faults`, undefined, {
        'x-chaos-token': process.env.CHAOS_TOKEN ?? 'change-me',
      })
    ).json,
    edgeBooking: (
      await http<{ upstreams: { upstream: string }[] }>('GET', `${EDGE}/v1/edge/upstreams`)
    ).json.upstreams.filter((u) => u.upstream === 'booking'),
  };
  const errBefore = await metricSum(BOOKING, 'errors_total', () => true);
  const tA = new Date().toISOString();
  const a = await burst(ev, seats.slice(1, 301), 10);
  cp.evidence.diagA = {
    bookingErrorsDelta: (await metricSum(BOOKING, 'errors_total', () => true)) - errBefore,
    edgeCircuitLog: execFileSync('docker', ['logs', '--since', tA, 'skylock-edge'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split(/\r?\n/)
      .filter((l) => l.includes('circuit state changed') || l.includes('"level":"error"'))
      .slice(0, 6),
  };
  cp.evidence.rnf08_budget05 = {
    successRate: a.ok / 300,
    amplification: Math.round(a.amplification * 1000) / 1000,
    statuses: a.statuses,
    p95: pct(a.lat, 95),
  };
  cp.check(
    'RNF08-SUCCESS',
    'con 30 % de errores en booking, éxito visto por el usuario (budget 0.5)',
    `${((a.ok / 300) * 100).toFixed(1)} %`,
    '≥ 95 %',
    a.ok / 300 >= 0.95,
  );
  cp.check(
    'RNF08-AMP',
    'amplificación de peticiones hacia booking (budget 0.5)',
    Math.round(a.amplification * 1000) / 1000,
    '< 1.5',
    a.amplification < 1.5,
  );
  console.log('== A/B: edge con RETRY_BUDGET_RATIO=0.1 (valor del prompt)');
  restartEdge('0.1');
  cp.onRollback(() => restartEdge('0.5'));
  await edgeUp();
  const tB = new Date().toISOString();
  const preB = (
    await http<{ upstreams: { upstream: string }[] }>('GET', `${EDGE}/v1/edge/upstreams`)
  ).json.upstreams.filter((u) => u.upstream === 'booking');
  const b = await burst(ev, seats.slice(301, 601), 10);
  // Diagnóstico del B ANTES de recrear el edge (al recrearlo se pierden sus logs).
  cp.evidence.diagB = {
    preB,
    // Resultado de cada intento del edge hacia booking (status o error de transporte).
    upstreamOutcomes: String((await http<string>('GET', `${EDGE}/metrics`)).json)
      .split(/\r?\n/)
      .filter((l) => l.startsWith('edge_upstream_requests_total{') && l.includes('upstream="booking"')),
    edgeLog: execFileSync('docker', ['logs', '--since', tB, 'skylock-edge'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split(/\r?\n/)
      .filter((l) => l.includes('circuit state changed') || l.includes('"level":"error"') || l.includes('ejected'))
      .slice(0, 8),
  };
  restartEdge('0.5');
  await edgeUp();
  await bookingFault();
  cp.evidence.rnf08_budget01 = {
    successRate: b.ok / 300,
    amplification: Math.round(b.amplification * 1000) / 1000,
    statuses: b.statuses,
  };
  cp.check(
    'AB-0.1',
    'con budget 0.1 la amplificación baja pero el éxito NO cumple RNF-08 (justifica 0.5)',
    `éxito ${((b.ok / 300) * 100).toFixed(1)} %, amp ${b.amplification.toFixed(3)}`,
    'éxito < 95 %, amp < amp(0.5)',
    b.ok / 300 < 0.95 && b.amplification < a.amplification,
  );

  // ── 3. Circuit breaker visible ───────────────────────────────────────────
  const p1Fault = await injectFault(cp, PRICING[0] as string, {
    mode: 'error',
    ratio: 1,
    status: 503,
    routes: ['/v1/pricing/*'],
    ttlMs: 30_000,
  });
  const lat3: number[] = [];
  let ok3 = 0;
  // Se muestrea el estado del circuito DURANTE el fallo: una sola lectura al final puede caer
  // justo cuando la sonda half_open lo reabrió/cerró (hallazgo de la 2ª corrida de F6).
  const seenStates = new Set<number>();
  const N3 = 150;
  for (let i = 0; i < N3; i++) {
    const t = performance.now();
    const r = await http('GET', `${EDGE}/v1/events/${ev}/pricing`);
    lat3.push(performance.now() - t);
    if (r.status === 200) ok3++;
    if (i % 10 === 9) {
      seenStates.add(
        await metricSum(EDGE, 'circuit_state', (l) => l.includes('upstream="pricing"') && l.includes('node="1"')),
      );
    }
  }
  const cbState = Math.max(...seenStates);
  await p1Fault();
  cp.evidence.circuit = { ok: ok3, p95: pct(lat3, 95), circuitStatesSeen: [...seenStates] };
  cp.check(
    'CB',
    'pricing-1 al 100 % de errores: su circuito llega a ABRIRSE (circuit_state=2) y los clientes siguen recibiendo 200',
    `estados vistos=${[...seenStates].join(',')}, ${ok3}/${N3} ok, p95 ${pct(lat3, 95)} ms`,
    `incluye 2, ${N3}/${N3}, p95 < 1000`,
    cbState === 2 && ok3 === N3 && pct(lat3, 95) < 1000,
  );

  // ── 4. Latencia 3 s + corte total (Toxiproxy) ────────────────────────────
  const rmLat = await addToxic(cp, 'edge-pr-2', 'lat3s', 'latency', { latency: 3000 });
  await setProxy('edge-pr-3', false);
  cp.onRollback(() => setProxy('edge-pr-3', true));
  const lat4: number[] = [];
  let ok4 = 0;
  for (let i = 0; i < 60; i++) {
    const t = performance.now();
    const r = await http('GET', `${EDGE}/v1/events/${ev}/pricing`);
    lat4.push(performance.now() - t);
    if (r.status === 200) ok4++;
  }
  const { value: ups, ms: ejectMs } = await waitFor(
    'expulsión de pricing-2 y pricing-3',
    async () => {
      const u = (
        await http<{ upstreams: { upstream: string; node: string; ejected: boolean }[] }>(
          'GET',
          `${EDGE}/v1/edge/upstreams`,
        )
      ).json.upstreams.filter((x) => x.upstream === 'pricing');
      return u
        .filter((x) => x.ejected)
        .map((x) => x.node)
        .sort()
        .join(',') === '2,3'
        ? u
        : null;
    },
    20_000,
    250,
  );
  await rmLat();
  await setProxy('edge-pr-3', true);
  cp.evidence.toxiproxy = {
    ok: ok4,
    p50: pct(lat4, 50),
    p95: pct(lat4, 95),
    max: Math.round(Math.max(...lat4)),
    ejectedAfterMs: ejectMs,
    pricing: ups,
  };
  cp.check(
    'TOXI-P95',
    'latencia 3 s en pricing-2 + pricing-3 cortado: p95 de lecturas',
    `${pct(lat4, 95)} ms, ${ok4}/60 ok`,
    '< 1000 ms, 60/60',
    pct(lat4, 95) < 1000 && ok4 === 60,
  );
  cp.check(
    'EJECT',
    'outlier ejection de los nodos lento y caído (3 health checks fallidos)',
    ups
      .filter((x) => x.ejected)
      .map((x) => x.node)
      .join(','),
    '2,3',
    true,
  );

  // ── 5. Caché stale con todo pricing caído ────────────────────────────────
  for (const p of ['edge-pr-1', 'edge-pr-2', 'edge-pr-3']) await setProxy(p, false);
  const stale = await http<{ stale: boolean; servedFrom?: string; zones: unknown[] }>(
    'GET',
    `${EDGE}/v1/events/${ev}/pricing`,
  );
  for (const p of ['edge-pr-1', 'edge-pr-2', 'edge-pr-3']) await setProxy(p, true);
  cp.evidence.stale = {
    status: stale.status,
    header: stale.headers.get('x-served-from'),
    body: { stale: stale.json.stale, servedFrom: stale.json.servedFrom },
  };
  cp.check(
    'STALE',
    'pricing totalmente caído: el edge sirve el último precio con stale=true (CH-03)',
    `${stale.status} ${stale.headers.get('x-served-from')} stale=${stale.json.stale}`,
    '200 edge-cache stale=true',
    stale.status === 200 && stale.headers.get('x-served-from') === 'edge-cache' && stale.json.stale === true,
  );

  // ── 6. Rate limit por usuario ────────────────────────────────────────────
  const rl = await Promise.all(
    Array.from({ length: 60 }, () =>
      http(
        'POST',
        `${EDGE}/v1/reservations`,
        { eventId: ev, seatIds: [seats[0]] },
        { authorization: `Bearer ${token('greedy-user')}` },
      ),
    ),
  );
  const limited = rl.filter((r) => r.status === 429);
  const retryAfter = limited[0]?.headers.get('retry-after');
  cp.evidence.rateLimit = { limited: limited.length, retryAfter };
  cp.check(
    'RATE',
    '60 peticiones instantáneas de un usuario (burst 40): 429 con Retry-After',
    `${limited.length} × 429, Retry-After=${retryAfter}`,
    '≈20 × 429, Retry-After presente',
    limited.length >= 15 && limited.length <= 25 && !!retryAfter,
  );

  // ── 7. Tormenta de reintentos ────────────────────────────────────────────
  await delay(1500);
  const storm = await injectFault(cp, BOOKING, {
    mode: 'error',
    ratio: 1,
    status: 503,
    routes: ['/v1/reservations'],
    ttlMs: 30_000,
  });
  const s = await burst(ev, seats.slice(601, 691), 10);
  const cbBooking = await metricSum(EDGE, 'circuit_state', (l) => l.includes('upstream="booking"'));
  await storm();
  cp.evidence.storm = {
    amplification: Math.round(s.amplification * 1000) / 1000,
    statuses: s.statuses,
    circuitBooking: cbBooking,
  };
  cp.check(
    'STORM',
    'booking 100 % caído: amplificación acotada (sin retry storm) y circuito de booking abierto',
    `amp ${s.amplification.toFixed(3)}, circuit=${cbBooking}`,
    'amp < 1.5, circuit=2',
    s.amplification < 1.5 && cbBooking === 2,
  );
  const { ms: recoverMs } = await waitFor(
    'circuito de booking cerrado de nuevo',
    async () => {
      const r = await reserve('recover-user', ev, [seats[691] as string]);
      return r.status === 201 ? true : null;
    },
    20_000,
    500,
  );
  cp.check(
    'HALF-OPEN',
    'tras la tormenta, la sonda half_open cierra el circuito y vuelven los 201',
    `${recoverMs} ms`,
    '< 20000 ms',
    recoverMs < 20_000,
  );

  // ── 8. SSE agregado ──────────────────────────────────────────────────────
  const ac = new AbortController();
  const events: string[] = [];
  const sse = fetch(`${EDGE}/v1/stream?types=tx_phase`, { signal: ac.signal })
    .then(async (res) => {
      const reader = res.body?.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = (await reader?.read()) ?? { done: true, value: undefined };
        if (done) return;
        events.push(dec.decode(value));
      }
    })
    .catch(() => undefined);
  await delay(500);
  const r8 = await reserve('sse-user', ev, [seats[692] as string]);
  const txId = r8.json.transactionId ?? '';
  const { ms: sseMs } = await waitFor(
    'tx_phase por SSE',
    async () => (events.join('').includes(txId) && events.join('').includes('COMMITTED') ? true : null),
    5000,
    50,
  );
  ac.abort();
  await sse;
  cp.check(
    'SSE',
    'el tx_phase COMMITTED de booking llega al panel por /v1/stream del edge',
    `${sseMs} ms`,
    '< 5000 ms',
    !!txId,
  );
}

void cp.run(main);
