// RNF-03: ≥ 500 RPS sostenidos en lecturas (/seats y /pricing) sin errores 5xx.
// Evento de 320 asientos (como `concierto-2026`): el mapa completo pesa ≈ 40 KB por respuesta.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { EDGE, seed, summarize } from './lib.js';

const RATE = Number(__ENV.RATE || 500);
const DURATION = __ENV.DURATION || '60s';
const server5xx = new Counter('sk_5xx');

export const options = {
  setupTimeout: '120s',
  scenarios: {
    reads: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 100,
      maxVUs: 400,
    },
  },
  thresholds: {
    sk_5xx: ['count==0'],
    'http_req_duration{name:seats}': ['p(95)<300'],
    'http_req_duration{name:pricing}': ['p(95)<300'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const eventId = `k6-read-${Date.now()}`;
  seed(eventId, [
    { zone: 'VIP', rows: 2, seatsPerRow: 10, price: 25000 },
    { zone: 'PLATEA', rows: 5, seatsPerRow: 20, price: 12000 },
    { zone: 'GENERAL', rows: 10, seatsPerRow: 20, price: 6000 },
  ]);
  return { eventId };
}

export default function (d) {
  const seats = __ITER % 2 === 0;
  const r = seats
    ? http.get(`${EDGE}/v1/events/${d.eventId}/seats`, { tags: { name: 'seats' }, timeout: '5s' })
    : http.get(`${EDGE}/v1/events/${d.eventId}/pricing`, { tags: { name: 'pricing' }, timeout: '5s' });
  if (r.status >= 500 || r.status === 0)
    server5xx.add(1, { name: seats ? 'seats' : 'pricing', status: String(r.status) });
  check(r, { 'lectura 200': (x) => x.status === 200 });
}

export function handleSummary(data) {
  return summarize(`reads-${RATE}rps`, data, { rate: RATE, duration: DURATION });
}
