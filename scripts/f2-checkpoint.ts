/**
 * Checkpoint F2 contra el stack real (docker compose up):
 *   1. 500 peticiones concurrentes por el MISMO asiento ⇒ exactamente 1 éxito (RF-SEAT-09).
 *   2. Un seguidor responde 307 hacia el líder (RF-SEAT-08).
 *   3. docker kill del líder ⇒ nuevo líder con term mayor en < 5 s y escrituras en < 8 s (RNF-04).
 *   4. El lock confirmado sobrevive a la elección (RNF-05) y las invariantes siguen en 0.
 *   5. El nodo muerto vuelve, recupera el log y el clúster converge a un único líder.
 * Uso: npx tsx scripts/f2-checkpoint.ts   → artifacts/f2/checkpoint-<ts>.json (exit 1 si FAIL)
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const NODES: Record<number, { port: number; container: string }> = {
  1: { port: 7001, container: 'skylock-seatlock-1' },
  2: { port: 7002, container: 'skylock-seatlock-2' },
  3: { port: 7003, container: 'skylock-seatlock-3' },
};
const TOXIPROXY = process.env.TOXIPROXY_URL ?? 'http://localhost:8474';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'change-me-admin';
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 500);

interface ClusterState {
  nodeId: number;
  role: string;
  leaderId: number | null;
  term: number;
  commitLsn: number;
  logLsn: number;
}

interface Assertion {
  id: string;
  description: string;
  observed: number | string | boolean;
  expected: string;
  pass: boolean;
}

const assertions: Assertion[] = [];
/** Proxies deshabilitados por la partición: se rehabilitan siempre (rollback). */
let cutProxies: string[] = [];
/** Contenedor matado por el experimento: se restaura SIEMPRE, también si el script falla (rollback). */
let killedContainer: string | null = null;
const evidence: Record<string, unknown> = {};

function check(
  id: string,
  description: string,
  observed: number | string | boolean,
  expected: string,
  pass: boolean,
): void {
  assertions.push({ id, description, observed, expected, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}: ${description} → ${String(observed)} (esperado ${expected})`);
}

const base = (id: number): string => `http://localhost:${NODES[id]?.port ?? 0}`;

async function http(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  timeoutMs = 4000,
): Promise<{ status: number; headers: Headers; json: unknown }> {
  const res = await fetch(url, {
    method,
    redirect: 'manual',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text; // cuerpo no JSON (p. ej. 307 sin cuerpo)
  }
  return { status: res.status, headers: res.headers, json };
}

async function state(id: number): Promise<ClusterState | null> {
  try {
    const r = await http('GET', `${base(id)}/v1/cluster/state`, undefined, {}, 800);
    return r.status === 200 ? (r.json as ClusterState) : null;
  } catch {
    return null; // nodo caído o sin responder: se trata como ausente
  }
}

async function states(ids: number[]): Promise<ClusterState[]> {
  return (await Promise.all(ids.map(state))).filter((s): s is ClusterState => s !== null);
}

/** Un único líder reconocido por todos los nodos vivos indicados. */
async function agreedLeader(ids: number[]): Promise<ClusterState | null> {
  const ss = await states(ids);
  if (ss.length !== ids.length) return null;
  const leaders = ss.filter((s) => s.role === 'LEADER');
  if (leaders.length !== 1) return null;
  const leader = leaders[0] as ClusterState;
  return ss.every((s) => s.leaderId === leader.nodeId) ? leader : null;
}

async function waitFor<T>(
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

function percentile(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
}

async function setProxy(name: string, enabled: boolean): Promise<void> {
  const r = await http('POST', `${TOXIPROXY}/proxies/${name}`, { enabled });
  if (r.status !== 200) throw new Error(`toxiproxy ${name} → ${r.status}`);
}

/** Aísla un nodo cortando sus 4 enlaces dirigidos con los peers (ADR-0007 §1). */
async function isolate(id: number, peers: number[]): Promise<void> {
  cutProxies = peers.flatMap((p) => [`sl-${id}-${p}`, `sl-${p}-${id}`]);
  for (const name of cutProxies) await setProxy(name, false);
}

async function heal(): Promise<void> {
  for (const name of cutProxies) await setProxy(name, true);
  cutProxies = [];
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

async function main(): Promise<void> {
  const all = [1, 2, 3];
  console.log('== Esperando un líder acordado por las 3 réplicas…');
  const { value: leader0 } = await waitFor('líder inicial', () => agreedLeader(all), 30_000);
  console.log(`   líder ${leader0.nodeId} (term ${leader0.term})`);
  evidence.initialLeader = leader0;

  // ── Seed ────────────────────────────────────────────────────────────────
  const eventId = `F2-${Date.now()}`;
  const seed = await http(
    'POST',
    `${base(leader0.nodeId)}/v1/events`,
    { eventId, name: 'Checkpoint F2', zones: [{ zone: 'A', rows: 5, seatsPerRow: 10 }] },
    { 'x-admin-token': ADMIN_TOKEN, 'idempotency-key': randomUUID() },
  );
  if (seed.status !== 201) throw new Error(`seed falló: ${seed.status} ${JSON.stringify(seed.json)}`);
  const seat = `${eventId}:A:1A`;

  // ── 1. Mutex bajo concurrencia ──────────────────────────────────────────
  console.log(`== ${CONCURRENCY} peticiones concurrentes por ${seat}`);
  const lat: number[] = [];
  const results = await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      const t = performance.now();
      try {
        const r = await http('POST', `${base(leader0.nodeId)}/v1/locks`, {
          eventId,
          seatIds: [seat],
          txId: randomUUID(),
          ttlMs: 60_000,
        });
        lat.push(performance.now() - t);
        return { status: r.status, body: r.json as { code?: string; txId?: string; fencingToken?: string } };
      } catch (err) {
        return { status: 0, body: { code: (err as Error).name } };
      }
    }),
  );
  const ok = results.filter((r) => r.status === 201);
  const taken = results.filter((r) => r.status === 409 && r.body.code === 'SEAT_TAKEN');
  const other = results.filter((r) => r.status !== 201 && !(r.status === 409 && r.body.code === 'SEAT_TAKEN'));
  evidence.mutex = {
    requests: CONCURRENCY,
    created: ok.length,
    seatTaken: taken.length,
    other: other.map((o) => `${o.status}:${o.body.code ?? ''}`),
    latencyMs: {
      p50: Math.round(percentile(lat, 50)),
      p95: Math.round(percentile(lat, 95)),
      p99: Math.round(percentile(lat, 99)),
    },
  };
  check('MUTEX-1', 'locks concedidos para el mismo asiento', ok.length, '== 1', ok.length === 1);
  check('MUTEX-2', 'rechazos 409 SEAT_TAKEN', taken.length, `== ${CONCURRENCY - 1}`, taken.length === CONCURRENCY - 1);
  const winner = ok[0]?.body ?? {};

  // ── 2. Redirección desde un seguidor ────────────────────────────────────
  const follower = all.find((id) => id !== leader0.nodeId) as number;
  const redirect = await http('POST', `${base(follower)}/v1/locks`, {
    eventId,
    seatIds: [`${eventId}:A:2A`],
    txId: randomUUID(),
  });
  check(
    'REDIRECT',
    `seguidor ${follower} responde 307 hacia el líder`,
    `${redirect.status} x-leader-id=${redirect.headers.get('x-leader-id')}`,
    `307 x-leader-id=${leader0.nodeId}`,
    redirect.status === 307 && redirect.headers.get('x-leader-id') === String(leader0.nodeId),
  );

  // Las réplicas aplican el lock (consistencia eventual acotada).
  await waitFor(
    'replicación del lock',
    async () => {
      const maps = await Promise.all(all.map((id) => http('GET', `${base(id)}/v1/events/${eventId}/seats`)));
      const locked = maps.every((m) =>
        (m.json as { seats: { seatId: string; status: string }[] }).seats.some(
          (s) => s.seatId === seat && s.status === 'LOCKED',
        ),
      );
      return locked ? true : null;
    },
    3000,
  );

  // ── 3. Matar al líder ────────────────────────────────────────────────────
  const victim = NODES[leader0.nodeId]?.container as string;
  const survivors = all.filter((id) => id !== leader0.nodeId);
  console.log(`== docker kill ${victim}`);
  const tKill = performance.now();
  docker('kill', victim);
  killedContainer = victim;
  const { value: leader1 } = await waitFor('nuevo líder', () => agreedLeader(survivors), 15_000, 25);
  const electionMs = Math.round(performance.now() - tKill);
  evidence.election = {
    killed: leader0.nodeId,
    newLeader: leader1.nodeId,
    oldTerm: leader0.term,
    newTerm: leader1.term,
    electionMs,
  };
  check('ELECT-1', 'tiempo hasta nuevo líder acordado (RTO elección)', electionMs, '< 5000 ms', electionMs < 5000);
  check('ELECT-2', 'term del nuevo líder es mayor', leader1.term, `> ${leader0.term}`, leader1.term > leader0.term);

  // txId único por corrida pero fijo entre reintentos: los reintentos son idempotentes (RF-SEAT-06).
  const probeTxId = randomUUID();
  let lastProbe = '';
  const { ms: writeGapMs } = await waitFor(
    'primera escritura aceptada tras el kill',
    async () => {
      const r = await http('POST', `${base(leader1.nodeId)}/v1/locks`, {
        eventId,
        seatIds: [`${eventId}:A:3A`],
        txId: probeTxId,
      }).catch((err: unknown) => ({ status: 0, json: (err as Error).message }));
      lastProbe = `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`;
      return r.status === 201 ? true : null;
    },
    15_000,
  );
  const writesRecoveredMs = electionMs + writeGapMs;
  evidence.lastProbeResponse = lastProbe;
  check(
    'ELECT-3',
    'escrituras recuperadas tras matar al líder',
    writesRecoveredMs,
    '< 8000 ms',
    writesRecoveredMs < 8000,
  );

  // ── 4. El lock confirmado sobrevive ──────────────────────────────────────
  const txId = (winner as { txId?: string }).txId ?? '';
  const txAfter = await http('GET', `${base(leader1.nodeId)}/internal/tx/${txId}`);
  const tx = txAfter.json as { state?: string; fencingToken?: string };
  check(
    'DURABLE',
    'el lock ganador sigue LOCKED con el mismo fencing token en el nuevo líder',
    `${tx.state} ${tx.fencingToken}`,
    `LOCKED ${(winner as { fencingToken?: string }).fencingToken}`,
    tx.state === 'LOCKED' && tx.fencingToken === (winner as { fencingToken?: string }).fencingToken,
  );

  // ── 5. Vuelve el nodo muerto ─────────────────────────────────────────────
  console.log(`== docker start ${victim}`);
  docker('start', victim);
  killedContainer = null;
  const { value: leader2, ms: rejoinMs } = await waitFor(
    'clúster de 3 con líder único',
    () => agreedLeader(all),
    30_000,
    100,
  );
  const { value: lsns } = await waitFor(
    'logs convergen',
    async () => {
      const ss = await states(all);
      const commits = new Set(ss.map((s) => s.commitLsn));
      return ss.length === 3 && commits.size === 1
        ? ss.map((s) => ({ nodeId: s.nodeId, commitLsn: s.commitLsn, term: s.term }))
        : null;
    },
    10_000,
    100,
  );
  evidence.rejoin = { leader: leader2.nodeId, term: leader2.term, rejoinMs, commitLsns: lsns };
  check(
    'REJOIN',
    'tras volver el nodo, un único líder y commitLsn idéntico en las 3 réplicas',
    lsns.map((l) => l.commitLsn).join('/'),
    'iguales',
    true,
  );

  // ── 6. Partición: el líder queda en minoría (CH-02/CH-10 en miniatura) ──
  const isolated = leader2.nodeId;
  const majority = all.filter((id) => id !== isolated);
  console.log(`== partición Toxiproxy: {${isolated}} | {${majority.join(',')}}`);
  const tCut = performance.now();
  await isolate(isolated, majority);
  const { value: minorityRole } = await waitFor(
    'minoría en READ_ONLY',
    async () => {
      const s = await state(isolated);
      return s && s.role === 'READ_ONLY' ? s.role : null;
    },
    5000,
    25,
  );
  // Medido desde el inicio del corte (incluye las llamadas a la API de Toxiproxy).
  const readOnlyMs = Math.round(performance.now() - tCut);
  const { value: majorityLeader } = await waitFor('líder en la mayoría', () => agreedLeader(majority), 5000, 25);
  const majorityLeaderMs = Math.round(performance.now() - tCut);
  const minorityWrite = await http('POST', `${base(isolated)}/v1/locks`, {
    eventId,
    seatIds: [`${eventId}:A:4A`],
    txId: randomUUID(),
  });
  const majorityWrite = await http('POST', `${base(majorityLeader.nodeId)}/v1/locks`, {
    eventId,
    seatIds: [`${eventId}:A:4A`],
    txId: randomUUID(),
  });
  evidence.partition = {
    isolated,
    readOnlyMs,
    majorityLeader: majorityLeader.nodeId,
    majorityLeaderMs,
    minorityWrite: { status: minorityWrite.status, code: (minorityWrite.json as { code?: string }).code },
    majorityWriteStatus: majorityWrite.status,
  };
  check(
    'SPLIT-1',
    `nodo aislado ${isolated} pasa a READ_ONLY`,
    `${minorityRole} en ${readOnlyMs} ms`,
    'READ_ONLY < 5000 ms',
    true,
  );
  check(
    'SPLIT-2',
    'la minoría rechaza escrituras',
    `${minorityWrite.status} ${(minorityWrite.json as { code?: string }).code}`,
    '503 NOT_ENOUGH_REPLICAS',
    minorityWrite.status === 503 && (minorityWrite.json as { code?: string }).code === 'NOT_ENOUGH_REPLICAS',
  );
  check(
    'SPLIT-3',
    'la mayoría elige líder y acepta escrituras',
    majorityWrite.status,
    '201',
    majorityWrite.status === 201,
  );
  await heal();
  const { value: healed, ms: healMs } = await waitFor('un único líder tras sanar', () => agreedLeader(all), 15_000, 50);
  await waitFor(
    'logs convergen tras sanar',
    async () => {
      const ss = await states(all);
      return ss.length === 3 && new Set(ss.map((s) => s.commitLsn)).size === 1 ? true : null;
    },
    10_000,
    100,
  );
  evidence.healed = { leader: healed.nodeId, term: healed.term, healMs };
  check(
    'SPLIT-4',
    'al sanar converge a un único líder y un único log',
    `líder ${healed.nodeId} en ${healMs} ms`,
    'único',
    true,
  );

  const audits = await Promise.all(all.map((id) => http('GET', `${base(id)}/v1/audit/invariants`)));
  const violations = audits.reduce((acc, a) => acc + Number((a.json as { violations: number }).violations), 0);
  check('INVARIANT', 'violaciones de invariantes en las 3 réplicas', violations, '== 0', violations === 0);

  // Evidencia del protocolo Bully en los logs estructurados del ganador.
  const logs = docker('logs', '--since', '2m', NODES[leader1.nodeId]?.container as string);
  evidence.bullyLogLines = logs
    .split('\n')
    .filter((l) => l.includes('"msg":"bully"') || l.includes('"msg":"leader elected"'))
    .slice(-12);
}

const startedAt = new Date().toISOString();
main()
  .catch((err: unknown) => {
    check('RUN', 'ejecución del checkpoint', (err as Error).message, 'sin errores', false);
  })
  .finally(() => {
    const restore = cutProxies.length > 0 ? heal() : Promise.resolve();
    void restore.catch((err: unknown) => console.error('rollback de toxiproxy falló', err));
    if (killedContainer) {
      console.log(`rollback: docker start ${killedContainer}`);
      docker('start', killedContainer);
    }
    const verdict = assertions.length > 0 && assertions.every((a) => a.pass) ? 'PASS' : 'FAIL';
    const ts = startedAt.replace(/[:.]/g, '-');
    mkdirSync('artifacts/f2', { recursive: true });
    const path = `artifacts/f2/checkpoint-${ts}.json`;
    writeFileSync(path, JSON.stringify({ checkpoint: 'F2', startedAt, verdict, assertions, evidence }, null, 2));
    console.log(`\nVEREDICTO ${verdict} → ${path}`);
    process.exitCode = verdict === 'PASS' ? 0 : 1;
  });
