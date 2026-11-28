/**
 * Checkpoint F8 (panel de operaciones) contra el stack real, SIEMPRE a través del nginx del panel
 * (http://localhost:3000/api → edge), igual que el navegador:
 *   1. El panel se sirve y cada endpoint que consumen sus 6 vistas responde 200 con datos reales.
 *   2. Reserva desde un "usuario del panel" (token demo) → 201 COMMITTED.
 *   3. Latencia SSE: el evento `seat_sold` de cada reserva llega por /api/v1/stream en < 500 ms
 *      (p95) desde la respuesta 201 — es lo que pinta el mapa en vivo.
 *   4. La traza de la reserva (cascada) trae las fases 2PC persistidas.
 *   5. El mapa leído por el panel refleja los asientos vendidos.
 * Uso: npx tsx scripts/f8-checkpoint.ts → artifacts/f8/checkpoint-<ts>.json
 */
import { randomUUID } from 'node:crypto';
import { ADMIN_TOKEN, Checkpoint, http, seatLockLeaderPort, waitFor } from './lib/harness.js';

const PANEL = process.env.PANEL_URL ?? 'http://localhost:3000';
const API = `${PANEL}/api`;
const N = 20;

interface StreamMsg {
  type: string;
  data: Record<string, unknown>;
  at: number;
}

/** Cliente SSE mínimo sobre fetch (como EventSource del navegador) con marca de llegada. */
function openStream(types: string[]): { events: StreamMsg[]; ready: Promise<void>; close: () => void } {
  const controller = new AbortController();
  const events: StreamMsg[] = [];
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((r) => (resolveReady = r));
  void (async () => {
    const res = await fetch(`${API}/v1/stream?types=${types.join(',')}`, {
      signal: controller.signal,
      headers: { accept: 'text/event-stream' },
    });
    if (!res.body) throw new Error('SSE sin cuerpo');
    resolveReady();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const type = /^event: ?(.*)$/m.exec(frame)?.[1];
        const data = /^data: ?(.*)$/m.exec(frame)?.[1];
        if (type && data) {
          try {
            events.push({
              type,
              data: (JSON.parse(data) as { data: Record<string, unknown> }).data,
              at: performance.now(),
            });
          } catch {
            // frame no JSON (comentario/keep-alive)
          }
        }
      }
    }
  })().catch(() => resolveReady());
  return { events, ready, close: () => controller.abort() };
}

const cp = new Checkpoint('F8');

async function main(): Promise<void> {
  // 1. Panel + endpoints de sus vistas.
  const index = await http<string>('GET', `${PANEL}/`);
  cp.check(
    'PANEL',
    'el panel se sirve (index con #root)',
    index.status,
    '200 y #root',
    index.status === 200 && String(index.json).includes('id="root"'),
  );

  const eventId = `f8-${Date.now()}`;
  const leader = await seatLockLeaderPort();
  const created = await http(
    'POST',
    `http://localhost:${leader}/v1/events`,
    { eventId, name: 'F8 panel', zones: [{ zone: 'A', rows: 3, seatsPerRow: 10 }] },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  if (created.status !== 201) throw new Error(`seed seat-lock → ${created.status}`);
  await http(
    'POST',
    'http://localhost:7201/v1/pricing/' + eventId + '/rebase',
    { zone: 'A', basePrice: 12_000 },
    { 'x-admin-token': ADMIN_TOKEN },
  );
  await waitFor(
    'precio visible vía panel',
    async () => ((await http('GET', `${API}/v1/events/${eventId}/pricing`)).status === 200 ? true : null),
    5000,
    100,
  );

  const endpoints: [string, string, (j: unknown) => boolean][] = [
    ['topology', '/v1/topology', (j) => ((j as { containers: unknown[] }).containers?.length ?? 0) >= 14],
    [
      'cluster',
      '/v1/cluster',
      (j) => typeof (j as { seatLock?: { leaderId: unknown } }).seatLock?.leaderId === 'number',
    ],
    [
      'metrics',
      '/v1/metrics/summary',
      (j) => typeof (j as { reservations?: { count: unknown } }).reservations?.count === 'number',
    ],
    ['scenarios', '/v1/chaos/scenarios', (j) => Array.isArray(j) && j.length === 11], // CH-01..CH-11 (CH-11 añadido en el ATAM v2),
    ['seats', `/v1/events/${eventId}/seats`, (j) => (j as { seats: unknown[] }).seats?.length === 30],
    ['pricing', `/v1/events/${eventId}/pricing`, (j) => ((j as { zones: unknown[] }).zones?.length ?? 0) === 1],
  ];
  const ep: Record<string, number> = {};
  for (const [name, path, valid] of endpoints) {
    const r = await http('GET', `${API}${path}`);
    ep[name] = r.status;
    cp.check(
      `API-${name}`,
      `GET ${path} vía panel`,
      `${r.status}${valid(r.json) ? '' : ' (forma inválida)'}`,
      '200 con datos reales',
      r.status === 200 && valid(r.json),
    );
  }

  // 2–3. Reservas desde el panel con stream abierto.
  const stream = openStream(['seat_sold', 'tx_phase']);
  await stream.ready;
  await new Promise((r) => setTimeout(r, 300)); // el agregador ya está suscrito a las fuentes
  const token = (await http<{ token: string }>('POST', `${API}/v1/auth/demo-token`)).json.token;
  const seats = (
    await http<{ seats: { seatId: string }[] }>('GET', `${API}/v1/events/${eventId}/seats`)
  ).json.seats.map((s) => s.seatId);
  const results: { txId: string; status: number; respondedAt: number; seat: string }[] = [];
  for (let i = 0; i < N; i++) {
    const seat = seats[i] as string;
    const r = await http<{ transactionId: string; status: string }>(
      'POST',
      `${API}/v1/reservations`,
      { eventId, seatIds: [seat] },
      { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
      8000,
    );
    results.push({ txId: r.json.transactionId, status: r.status, respondedAt: performance.now(), seat });
  }
  const ok = results.filter((r) => r.status === 201);
  cp.check(
    'RESERVE',
    `${N} reservas desde el panel (token demo)`,
    `${ok.length}/${N} × 201`,
    `${N}/${N}`,
    ok.length === N,
  );

  await new Promise((r) => setTimeout(r, 1500)); // margen para eventos rezagados (si los hay, cuentan como lentos)
  stream.close();
  // Desfase con signo (negativo = el evento llegó ANTES que la respuesta 201: seat-lock lo publica al
  // aplicar el commit, antes de que booking responda). Para la aserción solo cuenta el retraso (≥ 0).
  const offsets = ok.map((r) => {
    const e = stream.events.find((x) => x.type === 'seat_sold' && x.data.txId === r.txId);
    return e ? e.at - r.respondedAt : Number.POSITIVE_INFINITY;
  });
  const lat = offsets.map((x) => Math.max(0, x));
  const sorted = [...lat].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? Number.POSITIVE_INFINITY;
  const missing = lat.filter((x) => !Number.isFinite(x)).length;
  cp.evidence.sse = {
    signedOffsetMs: offsets.map((x) => (Number.isFinite(x) ? Math.round(x) : null)),
    beforeResponse: offsets.filter((x) => x < 0).length,
    missing,
    events: stream.events.length,
  };
  cp.check(
    'SSE',
    'seat_sold llega al panel tras la respuesta 201 (p95)',
    `${Math.round(p95)} ms, ${missing} perdidos`,
    '< 500 ms, 0 perdidos',
    p95 < 500 && missing === 0,
  );

  // 4. Traza.
  const first = ok[0];
  if (first) {
    const tr = await http<{ state: string; phases: { phase: string; participant: string }[] }>(
      'GET',
      `${API}/v1/reservations/${first.txId}`,
    );
    const names = tr.json.phases.map((p) => `${p.phase}:${p.participant}`);
    cp.evidence.trace = names;
    const need = ['prepare:seat-lock', 'prepare:billing', 'commit:seat-lock', 'commit:billing'];
    cp.check(
      'TRACE',
      'la traza trae las fases 2PC',
      `${tr.json.state} · ${names.length} fases`,
      `COMMITTED con ${need.join(', ')}`,
      tr.json.state === 'COMMITTED' && need.every((n) => names.includes(n)),
    );
  }

  // 5. Mapa coherente (lectura de réplica con consistencia eventual acotada).
  const { value: sold } = await waitFor(
    'mapa con los asientos vendidos',
    async () => {
      const m = await http<{ seats: { seatId: string; status: string }[] }>('GET', `${API}/v1/events/${eventId}/seats`);
      const n = m.json.seats.filter((s) => s.status === 'SOLD').length;
      return n === ok.length ? n : null;
    },
    3000,
    100,
  );
  cp.check('MAP', 'el mapa del panel muestra los asientos vendidos', sold, String(ok.length), sold === ok.length);
}

void cp.run(main);
