/** Utilidades comunes de los checkpoints contra el stack real (aserciones, HTTP, Docker, Toxiproxy). */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export interface Assertion {
  id: string;
  description: string;
  observed: number | string | boolean;
  expected: string;
  pass: boolean;
}

export const TOXIPROXY = process.env.TOXIPROXY_URL ?? 'http://localhost:8474';
export const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'change-me-admin';

export class Checkpoint {
  readonly assertions: Assertion[] = [];
  readonly evidence: Record<string, unknown> = {};
  private readonly rollbacks: (() => Promise<void> | void)[] = [];
  private readonly startedAt = new Date().toISOString();

  constructor(readonly name: string) {}

  check(id: string, description: string, observed: number | string | boolean, expected: string, pass: boolean): void {
    this.assertions.push({ id, description, observed, expected, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}: ${description} → ${String(observed)} (esperado ${expected})`);
  }

  /** Registra cómo deshacer un efecto (contenedor matado, proxy cortado): se ejecuta siempre al final. */
  onRollback(fn: () => Promise<void> | void): () => void {
    this.rollbacks.push(fn);
    return () => {
      const i = this.rollbacks.indexOf(fn);
      if (i >= 0) this.rollbacks.splice(i, 1);
    };
  }

  async run(main: () => Promise<void>): Promise<void> {
    try {
      await main();
    } catch (err) {
      this.evidence.error = {
        message: (err as Error).message,
        stack: (err as Error).stack?.split(/\r?\n/).slice(0, 8),
      };
      this.check('RUN', 'ejecución del checkpoint', (err as Error).message, 'sin errores', false);
    } finally {
      for (const fn of [...this.rollbacks].reverse()) {
        try {
          await fn();
        } catch (err) {
          console.error('rollback falló', err);
        }
      }
      const verdict = this.assertions.length > 0 && this.assertions.every((a) => a.pass) ? 'PASS' : 'FAIL';
      const dir = `artifacts/${this.name.toLowerCase()}`;
      mkdirSync(dir, { recursive: true });
      const path = `${dir}/checkpoint-${this.startedAt.replace(/[:.]/g, '-')}.json`;
      writeFileSync(
        path,
        JSON.stringify(
          {
            checkpoint: this.name,
            startedAt: this.startedAt,
            verdict,
            assertions: this.assertions,
            evidence: this.evidence,
          },
          null,
          2,
        ),
      );
      console.log(`\nVEREDICTO ${verdict} → ${path}`);
      process.exitCode = verdict === 'PASS' ? 0 : 1;
    }
  }
}

export interface HttpResult<T = unknown> {
  status: number;
  headers: Headers;
  json: T;
}

export async function http<T = unknown>(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  timeoutMs = 4000,
): Promise<HttpResult<T>> {
  const res = await fetch(url, {
    method,
    redirect: 'manual',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((err: unknown) => {
    throw new Error(`${method} ${url} → ${(err as Error).name}: ${(err as Error).message} (timeout ${timeoutMs} ms)`, {
      cause: err,
    });
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text; // cuerpo no JSON
  }
  return { status: res.status, headers: res.headers, json: json as T };
}

/** Igual que `http` pero un fallo de red devuelve null (nodo caído). */
export async function tryHttp<T = unknown>(
  method: string,
  url: string,
  body?: unknown,
  timeoutMs = 800,
): Promise<HttpResult<T> | null> {
  try {
    return await http<T>(method, url, body, {}, timeoutMs);
  } catch {
    return null;
  }
}

export async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null>,
  timeoutMs: number,
  stepMs = 50,
): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  for (;;) {
    const v = await fn();
    if (v !== null) return { value: v, ms: Math.round(performance.now() - t0) };
    if (performance.now() - t0 > timeoutMs) throw new Error(`timeout esperando: ${what}`);
    await delay(stepMs);
  }
}

export function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

/**
 * Igual que `docker` pero SIN bloquear el event loop. Obligatorio mientras se mide tráfico: con
 * `execFileSync` el cliente medido se congela lo que dure el comando (hallazgo F9: un `docker stop`
 * de 5.4 s aparecía como "hueco del cliente" de 5.5–6 s en F4).
 */
export function dockerAsync(...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
  });
}

export async function setProxy(name: string, enabled: boolean): Promise<void> {
  const r = await http('POST', `${TOXIPROXY}/proxies/${name}`, { enabled });
  if (r.status !== 200) throw new Error(`toxiproxy ${name} → ${r.status}`);
}

/** Corta los enlaces dirigidos `<prefix>-a-b` y `<prefix>-b-a` entre el nodo y sus peers; devuelve los cortados. */
export async function isolate(
  cp: Checkpoint,
  prefix: string,
  node: number,
  peers: number[],
): Promise<() => Promise<void>> {
  const names = peers.flatMap((p) => [`${prefix}-${node}-${p}`, `${prefix}-${p}-${node}`]);
  for (const n of names) await setProxy(n, false);
  const heal = async (): Promise<void> => {
    for (const n of names) await setProxy(n, true);
  };
  const unregister = cp.onRollback(heal);
  return async () => {
    await heal();
    unregister();
  };
}

export async function kill(cp: Checkpoint, container: string): Promise<() => void> {
  docker('kill', container);
  const unregister = cp.onRollback(() => {
    docker('start', container);
  });
  return () => {
    docker('start', container);
    unregister();
  };
}

/** Líder de seat-lock acordado (para sembrar eventos y bloquear asientos). */
export async function seatLockLeaderPort(): Promise<number> {
  const { value } = await waitFor(
    'líder de seat-lock',
    async () => {
      for (const port of [7001, 7002, 7003]) {
        const r = await tryHttp<{ role: string }>('GET', `http://localhost:${port}/v1/cluster/state`);
        if (r?.json.role === 'LEADER') return port;
      }
      return null;
    },
    15_000,
  );
  return value;
}

export const CHAOS_TOKEN = process.env.CHAOS_TOKEN ?? 'change-me';

export interface FaultSpec {
  mode: 'error' | 'latency' | 'hang';
  ratio: number;
  status?: 500 | 502 | 503;
  latencyMs?: number;
  routes?: string[];
  ttlMs: number;
}

/** Inyecta un fallo con TTL en un nodo y registra su limpieza como rollback (ADR-0007 §3). */
export async function injectFault(cp: Checkpoint, baseUrl: string, spec: FaultSpec): Promise<() => Promise<void>> {
  const r = await http('POST', `${baseUrl}/internal/faults`, spec, { 'x-chaos-token': CHAOS_TOKEN });
  if (r.status !== 201) throw new Error(`fault en ${baseUrl} → ${r.status} ${JSON.stringify(r.json)}`);
  const clear = async (): Promise<void> => {
    await http('DELETE', `${baseUrl}/internal/faults`, undefined, { 'x-chaos-token': CHAOS_TOKEN });
  };
  const unregister = cp.onRollback(clear);
  return async () => {
    await clear();
    unregister();
  };
}

/** Añade un toxic a un proxy de Toxiproxy y registra su retirada como rollback. */
export async function addToxic(
  cp: Checkpoint,
  proxy: string,
  name: string,
  type: 'latency' | 'timeout' | 'reset_peer' | 'bandwidth',
  attributes: Record<string, number>,
  toxicity = 1,
  stream: 'downstream' | 'upstream' = 'downstream',
): Promise<() => Promise<void>> {
  const r = await http('POST', `${TOXIPROXY}/proxies/${proxy}/toxics`, { name, type, attributes, toxicity, stream });
  if (r.status !== 200) throw new Error(`toxic ${name} en ${proxy} → ${r.status} ${JSON.stringify(r.json)}`);
  const remove = async (): Promise<void> => {
    await http('DELETE', `${TOXIPROXY}/proxies/${proxy}/toxics/${name}`);
  };
  const unregister = cp.onRollback(remove);
  return async () => {
    await remove();
    unregister();
  };
}

/** Suma de una métrica Prometheus (todas las series que cumplen el filtro de etiquetas). */
export async function metricSum(
  baseUrl: string,
  name: string,
  labelFilter: (labels: string) => boolean = () => true,
): Promise<number> {
  const r = await http<string>('GET', `${baseUrl}/metrics`);
  return String(r.json)
    .split('\n')
    .filter((l) => l.startsWith(`${name}{`) || l.startsWith(`${name} `))
    .filter((l) => labelFilter(l.slice(name.length, l.lastIndexOf(' '))))
    .reduce((s, l) => s + Number(l.slice(l.lastIndexOf(' ') + 1)), 0);
}
