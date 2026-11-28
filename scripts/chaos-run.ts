/**
 * CLI de experimentos de caos (RF-CHAOS, §6.6):
 *   npx tsx scripts/chaos-run.ts CH-01 [CH-04 ...]
 *   npx tsx scripts/chaos-run.ts all
 * Lanza cada escenario en el chaos-autoscaler, espera su veredicto e imprime las aserciones.
 * El artefacto JSON lo escribe el propio orquestador en artifacts/chaos/CH-0X-<ts>.json.
 * Sale con código 1 si algún escenario termina en FAIL o DIRTY (los tests de caos fallan el pipeline, §11).
 */
import { setTimeout as delay } from 'node:timers/promises';

const CHAOS = process.env.CHAOS_URL ?? 'http://localhost:7500';
const TOKEN = process.env.CHAOS_TOKEN ?? 'change-me';
const ALL = ['CH-01', 'CH-02', 'CH-03', 'CH-04', 'CH-05', 'CH-06', 'CH-07', 'CH-08', 'CH-09', 'CH-10', 'CH-11'];

interface AssertionResult {
  id: string;
  description: string;
  metric: string;
  op: string;
  threshold: number;
  observed: number | null;
  pass: boolean;
  unit?: string;
}
interface Experiment {
  experimentId: string;
  scenario: string;
  status: string;
  verdict: string | null;
  assertions: AssertionResult[];
  error: string | null;
  rollbackError: string | null;
  artifactPath: string | null;
  timeline: { type: string; monotonicMs: number }[];
}

async function json<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${CHAOS}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-chaos-token': TOKEN },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function runOne(id: string): Promise<boolean> {
  const started = await json<{ experimentId?: string; detail?: string }>('POST', '/v1/chaos/run', {
    scenario: id,
    params: {},
  });
  if (started.status !== 202 || !started.body.experimentId) {
    console.log(`${id}: no se pudo lanzar (${started.status} ${started.body.detail ?? ''})`);
    return false;
  }
  const t0 = performance.now();
  let exp: Experiment | null = null;
  for (;;) {
    await delay(1000);
    exp = (await json<Experiment>('GET', `/v1/chaos/experiments/${started.body.experimentId}`)).body;
    if (exp.status === 'FINISHED' || exp.status === 'DIRTY') break;
    if (performance.now() - t0 > 180_000) {
      console.log(`${id}: sin veredicto tras 180 s`);
      return false;
    }
  }
  const ok = exp.verdict === 'PASS' && exp.status === 'FINISHED';
  console.log(
    `\n${ok ? 'PASS' : 'FAIL'}  ${id}  (${Math.round((performance.now() - t0) / 1000)} s, ${exp.status}) → ${exp.artifactPath ?? 'sin artefacto'}`,
  );
  for (const a of exp.assertions) {
    console.log(
      `   ${a.pass ? '✓' : '✗'} ${a.description}: ${a.observed ?? 'n/d'}${a.unit ?? ''} (esperado ${a.op} ${a.threshold}${a.unit ?? ''})`,
    );
  }
  if (exp.error) console.log(`   error: ${exp.error}`);
  if (exp.rollbackError) console.log(`   rollback: ${exp.rollbackError}`);
  return ok;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const ids = args.length === 0 || args.includes('all') ? ALL : args.map((a) => a.toUpperCase());
  // Lista (no mapa por id): repetir un escenario (`CH-01 CH-01 CH-01`) cuenta cada corrida.
  const results: { id: string; ok: boolean }[] = [];
  for (const id of ids) {
    results.push({ id, ok: await runOne(id) });
    await delay(3000); // margen para que el sistema vuelva a régimen antes del siguiente escenario
  }
  const failed = results.filter((r) => !r.ok).map((r) => r.id);
  console.log(
    `\nResumen: ${ids.length - failed.length}/${ids.length} PASS${failed.length ? ` — FAIL: ${failed.join(', ')}` : ''}`,
  );
  process.exitCode = failed.length ? 1 : 0;
}

void main();
