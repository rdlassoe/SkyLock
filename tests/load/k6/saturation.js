// Curva de saturación de reservas: escalones de tasa de llegada (modelo abierto) para localizar
// el "codo" donde la latencia se dispara o aparecen errores/drops. Sin umbrales que fallen:
// el resultado es la curva (métricas etiquetadas por escalón).
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import exec from 'k6/execution';
import { EDGE, jwt, seedMany, summarize, uuid } from './lib.js';

const STEPS = (__ENV.STEPS || '50,100,200,300,400').split(',').map(Number);
const STEP_S = Number(__ENV.STEP_S || 30);
const latency = new Trend('sk_step_ms', true);
const fails = new Counter('sk_step_fail');
const oks = new Counter('sk_step_ok');
// 503 BACKPRESSURE del control de admisión (R-23): rechazo controlado, no fallo del sistema.
const shed = new Counter('sk_step_shed');
const okLatency = new Trend('sk_step_ok_ms', true);
// Asientos disjuntos por escalón: el escalón k empieza tras todos los asientos de los anteriores.
const OFFSET = Object.fromEntries(
  STEPS.map((r, k) => [String(r), STEPS.slice(0, k).reduce((s, x) => s + x * STEP_S * 1.1, 0)]),
);

export const options = {
  setupTimeout: '180s',
  scenarios: Object.fromEntries(
    STEPS.map((rate, k) => [
      `rps_${rate}`,
      {
        executor: 'constant-arrival-rate',
        rate,
        timeUnit: '1s',
        duration: `${STEP_S}s`,
        startTime: `${k * (STEP_S + 5)}s`,
        preAllocatedVUs: Math.max(50, rate),
        maxVUs: rate * 4,
        tags: { step: String(rate) },
      },
    ]),
  ),
  // Sub-métricas por escalón para que aparezcan en el resumen.
  thresholds: Object.fromEntries(
    STEPS.flatMap((r) => [
      [`sk_step_ms{step:${r}}`, ['p(95)>=0']],
      [`sk_step_fail{step:${r}}`, ['count>=0']],
      [`sk_step_ok{step:${r}}`, ['count>=0']],
      [`sk_step_shed{step:${r}}`, ['count>=0']],
      [`sk_step_ok_ms{step:${r}}`, ['p(95)>=0']],
    ]),
  ),
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const total = STEPS.reduce((s, r) => s + r * STEP_S, 0);
  const seats = seedMany(`k6-sat-${Date.now()}`, Math.ceil(total * 1.1), 5000);
  return { seats, tokens: Array.from({ length: 200 }, (_, i) => jwt(`k6-sat-${i}`)) };
}

export default function (d) {
  const i = exec.scenario.iterationInTest;
  const step = exec.scenario.name.replace('rps_', '');
  const p = d.seats[(Math.floor(OFFSET[step]) + i) % d.seats.length];
  const r = http.post(`${EDGE}/v1/reservations`, JSON.stringify({ eventId: p.e, seatIds: [p.s] }), {
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${d.tokens[i % d.tokens.length]}`,
      'idempotency-key': uuid(),
    },
    tags: { name: 'reserve' },
    timeout: '10s',
  });
  latency.add(r.timings.duration, { step });
  if (r.status === 201) {
    oks.add(1, { step });
    okLatency.add(r.timings.duration, { step });
  } else if (r.status === 503 && String(r.body).includes('Reservation capacity exhausted')) shed.add(1, { step });
  else fails.add(1, { step, status: String(r.status) });
  check(r, { 'reserva 201': (x) => x.status === 201 });
}

export function handleSummary(data) {
  return summarize('saturation', data, { steps: STEPS, stepSeconds: STEP_S });
}
