// Utilidades compartidas de las pruebas de carga k6 (F10).
import http from 'k6/http';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';

export const EDGE = __ENV.EDGE_URL || 'http://edge-proxy:8080';
const SECRET = __ENV.JWT_SECRET;
const ADMIN = __ENV.ADMIN_TOKEN;
const SEATLOCK = ['http://seat-lock-1:7001', 'http://seat-lock-2:7002', 'http://seat-lock-3:7003'];
const PRICING = 'http://pricing-1:7201';

const b64url = (s) => encoding.b64encode(s, 'rawurl');

/** JWT HS256 idéntico al del edge (packages/shared/src/security.ts). */
export function jwt(sub) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64url(JSON.stringify({ iat: now, exp: now + 3600, sub }));
  const sig = crypto.hmac('sha256', SECRET, `${h}.${p}`, 'base64rawurl');
  return `${h}.${p}.${sig}`;
}

export function uuid() {
  const b = crypto.randomBytes(16);
  const v = new Uint8Array(b);
  v[6] = (v[6] & 0x0f) | 0x40;
  v[8] = (v[8] & 0x3f) | 0x80;
  const hex = Array.from(v, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function leader() {
  for (const u of SEATLOCK) {
    const r = http.get(`${u}/v1/cluster/state`, { timeout: '2s' });
    if (r.status === 200 && r.json('role') === 'LEADER') return u;
  }
  throw new Error('no seat-lock leader');
}

/** Crea un evento (seat-lock + precio base) para la prueba; devuelve los seatIds. */
export function seed(eventId, zones) {
  const l = leader();
  const r = http.post(
    `${l}/v1/events`,
    JSON.stringify({
      eventId,
      name: `k6 ${eventId}`,
      zones: zones.map((z) => ({ zone: z.zone, rows: z.rows, seatsPerRow: z.seatsPerRow })),
    }),
    { headers: { 'content-type': 'application/json', 'x-admin-token': ADMIN }, timeout: '30s' },
  );
  if (r.status !== 201) throw new Error(`seed ${eventId} → ${r.status} ${r.body}`);
  for (const z of zones) {
    const p = http.post(
      `${PRICING}/v1/pricing/${eventId}/rebase`,
      JSON.stringify({ zone: z.zone, basePrice: z.price }),
      {
        headers: { 'content-type': 'application/json', 'x-admin-token': ADMIN },
      },
    );
    if (p.status !== 200) throw new Error(`rebase ${eventId}/${z.zone} → ${p.status}`);
  }
  // Espera a que el edge vea el precio (gossip) y el mapa.
  for (let i = 0; i < 100; i++) {
    if (http.get(`${EDGE}/v1/events/${eventId}/pricing`).status === 200) break;
  }
  // El mapa se lee en un seguidor: puede tardar unos ms en aplicar la creación (404 hasta entonces).
  for (let i = 0; i < 200; i++) {
    const m = http.get(`${EDGE}/v1/events/${eventId}/seats`, { timeout: '30s' });
    if (m.status === 200) return m.json('seats').map((s) => s.seatId);
  }
  throw new Error(`seat map of ${eventId} not readable`);
}

/**
 * Siembra `total` asientos repartidos en eventos de ≤ 5000 (límite de seat-lock: acota el tamaño de
 * una entrada del log replicado, R-20). Devuelve pares {e: eventId, s: seatId}.
 */
export function seedMany(prefix, total, price) {
  const PER = 5000;
  const pairs = [];
  for (let k = 0; k * PER < total; k++) {
    const eventId = `${prefix}-${k}`;
    const ids = seed(eventId, [
      { zone: 'A', rows: 100, seatsPerRow: 25, price },
      { zone: 'B', rows: 100, seatsPerRow: 25, price },
    ]);
    for (const s of ids) pairs.push({ e: eventId, s });
  }
  return pairs;
}

/** Resumen compacto + volcado completo a /artifacts (montado en artifacts/load). */
export function summarize(name, data, extra) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const m = data.metrics;
  const pick = (k) => (m[k] ? m[k].values : null);
  const compact = {
    test: name,
    // Sin iteraciones = el setup falló: el artefacto NO es un resultado de carga.
    valid: Boolean(m.iterations && m.iterations.values.count > 0),
    finishedAt: new Date().toISOString(),
    ...extra,
    http_req_duration: pick('http_req_duration'),
    http_req_failed: pick('http_req_failed'),
    http_reqs: pick('http_reqs'),
    iterations: pick('iterations'),
    dropped_iterations: pick('dropped_iterations'),
    checks: pick('checks'),
    custom: Object.fromEntries(
      Object.entries(m)
        .filter(([k]) => k.startsWith('sk_'))
        .map(([k, v]) => [k, v.values]),
    ),
    thresholds: Object.fromEntries(
      Object.entries(m)
        .filter(([, v]) => v.thresholds)
        .map(([k, v]) => [k, v.thresholds]),
    ),
  };
  return {
    [`/artifacts/${name}-${ts}.json`]: JSON.stringify(compact, null, 2),
    stdout: `\n${JSON.stringify(compact, null, 2)}\n`,
  };
}
