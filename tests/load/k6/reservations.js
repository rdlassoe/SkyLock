// RNF-02: p95 de POST /v1/reservations < 400 ms con 200 RPS y 3 réplicas; p99 < 800 ms.
// Tasa de llegada CONSTANTE (modelo abierto): si el sistema se frena, las peticiones no se
// "auto-regulan" como en un modelo cerrado; las que k6 no puede lanzar cuentan como dropped.
// Cada iteración reserva un asiento DISTINTO (sin contención): mide el camino feliz del 2PC.
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';
import { EDGE, jwt, seedMany, summarize, uuid } from './lib.js';

const RATE = Number(__ENV.RATE || 200);
const DURATION = __ENV.DURATION || '60s';
const USERS = 100; // ≥ RATE/20: respeta el rate limit por usuario del edge (20 rps)

const reserveMs = new Trend('sk_reserve_ms', true);
const outcomes = new Counter('sk_outcomes');

export const options = {
  setupTimeout: '120s',
  scenarios: {
    reservations: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 150,
      maxVUs: 600,
    },
  },
  thresholds: {
    'http_req_duration{name:reserve}': ['p(95)<400', 'p(99)<800'],
    'checks{name:reserve}': ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  // Capacidad ≥ RATE × duración (+10 %), en eventos de ≤ 5000 asientos.
  const seconds = Number(String(DURATION).replace('s', ''));
  const seats = seedMany(`k6-res-${Date.now()}`, Math.ceil(RATE * seconds * 1.1), 5000);
  const tokens = Array.from({ length: USERS }, (_, i) => jwt(`k6-user-${i}`));
  return { seats, tokens };
}

export default function (d) {
  const i = exec.scenario.iterationInTest;
  const p = d.seats[i % d.seats.length];
  const r = http.post(`${EDGE}/v1/reservations`, JSON.stringify({ eventId: p.e, seatIds: [p.s] }), {
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${d.tokens[i % d.tokens.length]}`,
      'idempotency-key': uuid(),
    },
    tags: { name: 'reserve' },
    timeout: '10s',
  });
  reserveMs.add(r.timings.duration);
  let code = '';
  try {
    code = r.json('code') || r.json('status') || '';
  } catch {
    code = '';
  }
  outcomes.add(1, { status: String(r.status), code: String(code) });
  check(r, { 'reserva 201': (x) => x.status === 201 }, { name: 'reserve' });
}

export function handleSummary(data) {
  return summarize(`reservations-${RATE}rps`, data, { rate: RATE, duration: DURATION });
}
