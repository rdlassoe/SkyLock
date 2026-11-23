/**
 * Checkpoint F4 (billing activo-pasivo) contra el stack real:
 *   1. Ráfaga de cobros (authorize + capture) y `docker stop` del primario a mitad (CH-04).
 *   2. RTO del failover < 5 s (controller) y hueco visto por el cliente.
 *   3. El alias `billing` resuelve, DESDE DENTRO de la red, al nuevo primario.
 *   4. 0 cobros perdidos, 0 dobles cobros, Σ capturado == Σ transacciones == Σ recibos.
 *   5. El primario viejo vuelve como PASSIVE y converge (mismo fingerprint del ledger).
 *   6. Primario zombi (docker pause/unpause): cercado por epoch, no cobra.
 * Uso: npx tsx scripts/f4-checkpoint.ts → artifacts/f4/checkpoint-<ts>.json
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Checkpoint, docker, dockerAsync, http, tryHttp, waitFor } from './lib/harness.js';

const NODES: Record<number, { port: number; container: string }> = {
  1: { port: 7401, container: 'skylock-billing-primary' },
  2: { port: 7402, container: 'skylock-billing-passive' },
};
const CHAOS = 'http://localhost:7500';
const TXS = Number(process.env.TXS ?? 200);
const CONCURRENCY = 8;

interface RepState {
  nodeId: number;
  role: 'PRIMARY' | 'PASSIVE';
  epoch: number;
  lastLsn: number;
  commitLsn: number;
  solo: boolean;
  fingerprint: string;
}
interface Ledger {
  capturedCents: number;
  transactionsCents: number;
  receiptsCents: number;
  duplicateTxIds: number;
  capturedTxIds: string[];
}
interface FailoverState {
  primaryNode: number | null;
  epoch: number;
  lastFailover: {
    totalMs: number;
    detectMs: number;
    promoteMs: number;
    aliasMs: number;
    newPrimary: number;
    at: number;
  } | null;
}

const cp = new Checkpoint('F4');
const base = (n: number): string => `http://localhost:${NODES[n]?.port ?? 0}`;

async function rep(n: number): Promise<RepState | null> {
  const r = await tryHttp<RepState>('GET', `${base(n)}/v1/replication/state`);
  return r?.status === 200 ? r.json : null;
}

/** Lo que hace un cliente sin alias: preguntar a ambos y usar el PRIMARY de mayor epoch. */
async function currentPrimary(): Promise<number | null> {
  const states = (await Promise.all([1, 2].map(rep))).filter((s): s is RepState => s !== null);
  const p = states.filter((s) => s.role === 'PRIMARY').sort((a, b) => b.epoch - a.epoch)[0];
  return p?.nodeId ?? null;
}

async function failoverState(): Promise<FailoverState> {
  return (await http<FailoverState>('GET', `${CHAOS}/v1/failover/state`)).json;
}

async function ledger(n: number): Promise<Ledger> {
  return (await http<Ledger>('GET', `${base(n)}/v1/audit/ledger`)).json;
}

async function metric(n: number, name: string): Promise<number> {
  const r = await tryHttp<string>('GET', `${base(n)}/metrics`);
  const line = String(r?.json ?? '')
    .split('\n')
    .find((l) => l.startsWith(name));
  return line ? Number(line.split(' ').pop()) : 0;
}

/** IP del contenedor en la red de alias (vacío si no está conectado). */
function aliasNetIp(container: string): string {
  return docker(
    'inspect',
    '-f',
    '{{with index .NetworkSettings.Networks "skylock-alias-net"}}{{.IPAddress}}{{end}}',
    container,
  );
}

interface TxOutcome {
  txId: string;
  amount: number;
  receiptId: string | null;
  attempts: number;
  okAt: number | null;
  error?: string;
}

/** Un cobro completo con reintentos idempotentes (mismo txId) y redescubrimiento del primario. */
async function charge(txId: string, amount: number): Promise<TxOutcome> {
  let attempts = 0;
  let authId: string | null = null;
  let lastErr = 'no primary found';
  const giveUpAt = performance.now() + 30_000; // ventana de reintento por tiempo, no por intentos
  while (performance.now() < giveUpAt) {
    attempts++;
    const p = await currentPrimary();
    if (p === null) {
      await delay(100);
      continue;
    }
    try {
      // 1 s por intento: en Docker Desktop el puerto publicado de un contenedor detenido puede dejar la
      // conexión colgada hasta el timeout del cliente (artefacto del proxy del host, no del sistema).
      if (!authId) {
        const a = await http<{ authId?: string; code?: string }>(
          'POST',
          `${base(p)}/v1/authorizations`,
          { txId, amountCents: amount },
          {},
          1000,
        );
        if (a.status !== 201 || !a.json.authId) throw new Error(`authorize ${a.status} ${a.json.code ?? ''}`);
        authId = a.json.authId;
      }
      const c = await http<{ receiptId?: string; code?: string }>(
        'POST',
        `${base(p)}/v1/authorizations/${authId}/capture`,
        undefined,
        {},
        1000,
      );
      if (c.status !== 200 || !c.json.receiptId) throw new Error(`capture ${c.status} ${c.json.code ?? ''}`);
      return { txId, amount, receiptId: c.json.receiptId, attempts, okAt: performance.now() };
    } catch (err) {
      lastErr = (err as Error).message;
      await delay(100);
    }
  }
  return { txId, amount, receiptId: null, attempts, okAt: null, error: lastErr };
}

async function main(): Promise<void> {
  const { value: p0 } = await waitFor('primario de billing', currentPrimary, 30_000);
  await waitFor(
    'controller conoce al primario',
    async () => ((await failoverState()).primaryNode === p0 ? true : null),
    10_000,
  );
  const passive0 = p0 === 1 ? 2 : 1;
  const fp0 = await failoverState();
  cp.evidence.initial = { primary: p0, epoch: fp0.epoch };

  // ── 1. Ráfaga con docker stop del primario ───────────────────────────────
  const ids = Array.from({ length: TXS }, () => ({
    txId: randomUUID(),
    amount: 1000 + Math.floor(Math.random() * 9000),
  }));
  const outcomes: TxOutcome[] = [];
  let next = 0;
  let stoppedAt: number | null = null;
  let stopDone: Promise<string> = Promise.resolve('');
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (next < ids.length) {
      const item = ids[next++];
      if (!item) break;
      outcomes.push(await charge(item.txId, item.amount));
      if (stoppedAt === null && outcomes.length >= Math.floor(TXS / 4)) {
        stoppedAt = performance.now();
        console.log(`== docker stop ${NODES[p0]?.container} (tras ${outcomes.length} cobros)`);
        stopDone = dockerAsync('stop', NODES[p0]?.container ?? '');
        cp.onRollback(() => {
          if (docker('inspect', '-f', '{{.State.Running}}', NODES[p0]?.container ?? '') !== 'true')
            docker('start', NODES[p0]?.container ?? '');
        });
      }
    }
  });
  await Promise.all(workers);
  await stopDone;

  const { value: fo } = await waitFor(
    'failover registrado',
    async () => {
      const s = await failoverState();
      return s.lastFailover && s.primaryNode === passive0 ? s : null;
    },
    15_000,
  );
  const lf = fo.lastFailover as NonNullable<FailoverState['lastFailover']>;
  cp.evidence.failover = lf;
  cp.check(
    'RTO',
    'failover del controller (1er health check fallido → alias movido)',
    lf.totalMs,
    '< 5000 ms',
    lf.totalMs < 5000,
  );
  // Hueco visto por el cliente = mayor intervalo entre dos cobros completados consecutivos.
  const done = outcomes
    .map((o) => o.okAt)
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b);
  const clientGap = Math.round(Math.max(0, ...done.slice(1).map((t, i) => t - (done[i] as number))));
  cp.evidence.clientGapMs = clientGap;
  cp.check(
    'CLIENT',
    'mayor intervalo sin cobros completados visto por el cliente',
    clientGap,
    '< 5000 ms',
    clientGap < 5000,
  );

  // ── 2. Alias resuelto desde dentro de la red ─────────────────────────────
  const newIp = aliasNetIp(NODES[passive0]?.container ?? '');
  const resolved = docker(
    'exec',
    'skylock-booking',
    'node',
    '-e',
    "require('dns').lookup('billing',{all:true},(e,a)=>console.log(e?'ERR':a.map(x=>x.address).join(',')))",
  );
  const viaAlias = docker('exec', 'skylock-booking', 'wget', '-qO-', 'http://billing:7400/v1/replication/state');
  const aliasRole = (JSON.parse(viaAlias) as RepState).nodeId;
  cp.evidence.alias = { resolved, newPrimaryIp: newIp, servedBy: aliasRole };
  cp.check(
    'ALIAS',
    '`billing` resuelve (desde booking) solo al nuevo primario',
    `${resolved} → nodo ${aliasRole}`,
    `${newIp} → nodo ${passive0}`,
    resolved === newIp && aliasRole === passive0,
  );

  // ── 3. Ni pérdidas ni dobles cobros ──────────────────────────────────────
  const ok = outcomes.filter((o) => o.receiptId !== null);
  const failed = outcomes.filter((o) => o.receiptId === null);
  const l = await ledger(passive0);
  const captured = new Set(l.capturedTxIds);
  const lost = ok.filter((o) => !captured.has(o.txId));
  const expectedCents = ok.reduce((s, o) => s + o.amount, 0);
  cp.evidence.ledger = {
    ...l,
    capturedTxIds: l.capturedTxIds.length,
    clientOk: ok.length,
    clientFailed: failed.map((f) => f.error),
    retries: outcomes.reduce((s, o) => s + o.attempts - 1, 0),
  };
  cp.check('ALL', 'cobros completados por el cliente', `${ok.length}/${TXS}`, `${TXS}/${TXS}`, ok.length === TXS);
  cp.check(
    'RPO',
    'cobros confirmados al cliente que faltan en el nuevo primario',
    lost.length,
    '== 0',
    lost.length === 0,
  );
  cp.check('DOUBLE', 'txIds con más de un cobro', l.duplicateTxIds, '== 0', l.duplicateTxIds === 0);
  const ourCaptured = l.capturedTxIds.filter((t) => ids.some((i) => i.txId === t)).length;
  cp.check(
    'EXACT',
    'cobros de la ráfaga en el ledger == cobros confirmados al cliente',
    `${ourCaptured} vs ${ok.length}`,
    'iguales',
    ourCaptured === ok.length,
  );
  cp.check(
    'SUMS',
    'Σ capturado == Σ transacciones == Σ recibos',
    `${l.capturedCents}/${l.transactionsCents}/${l.receiptsCents}`,
    'iguales',
    l.capturedCents === l.transactionsCents && l.transactionsCents === l.receiptsCents,
  );
  cp.evidence.expectedBurstCents = expectedCents;

  // ── 4. El viejo primario vuelve como PASSIVE y converge ──────────────────
  docker('start', NODES[p0]?.container ?? '');
  const { value: back } = await waitFor(
    'viejo primario de vuelta',
    async () => {
      const [a, b] = await Promise.all([rep(p0), rep(passive0)]);
      return a && b && a.lastLsn === b.lastLsn && a.fingerprint === b.fingerprint ? { a, b } : null;
    },
    30_000,
    200,
  );
  cp.evidence.rejoin = back;
  cp.check(
    'REJOIN',
    'vuelve como PASSIVE con el mismo ledger (fingerprint)',
    `${back.a.role} ${back.a.fingerprint}`,
    `PASSIVE ${back.b.fingerprint}`,
    back.a.role === 'PASSIVE',
  );
  await waitFor(
    'alias reconciliado',
    async () => (aliasNetIp(NODES[p0]?.container ?? '') === '' ? true : null),
    10_000,
    200,
  );
  cp.check(
    'ALIAS-2',
    'el nodo reincorporado NO recupera el alias',
    aliasNetIp(NODES[p0]?.container ?? '') || '(fuera de alias-net)',
    '(fuera de alias-net)',
    true,
  );
  await waitFor(
    'modo síncrono restablecido',
    async () => ((await rep(passive0))?.solo === false ? true : null),
    10_000,
    200,
  );

  // ── 5. Primario zombi ────────────────────────────────────────────────────
  const zombie = passive0;
  const other = p0;
  const zc = NODES[zombie]?.container ?? '';
  const preventedBefore = await metric(zombie, 'billing_double_charge_prevented_total');
  console.log(`== docker pause ${zc}`);
  docker('pause', zc);
  const unpause = cp.onRollback(() => {
    docker('unpause', zc);
  });
  await waitFor(
    'failover hacia el otro nodo',
    async () => ((await failoverState()).primaryNode === other ? true : null),
    15_000,
    100,
  );
  const zTx = randomUUID();
  // La petición se envía mientras el zombi está pausado: la atenderá en cuanto despierte.
  const pending = http<{ code?: string }>(
    'POST',
    `${base(zombie)}/v1/authorizations`,
    { txId: zTx, amountCents: 999 },
    {},
    8000,
  );
  await delay(200);
  docker('unpause', zc);
  unpause();
  const zr = await pending;
  await delay(1500);
  const zState = await rep(zombie);
  const preventedAfter = await metric(zombie, 'billing_double_charge_prevented_total');
  const onPrimary = await http<{ state: string }>('GET', `${base(other)}/internal/tx/${zTx}`);
  const zombieLogs = docker('logs', '--since', '30s', zc);
  const chaosLogs = docker('logs', '--since', '30s', 'skylock-chaos');
  // Dos caminos de fencing por epoch, según quién llegue primero al zombi tras el unpause:
  // su propio heartbeat recibe STALE_EPOCH del nodo de epoch mayor, o el controller lo degrada.
  const viaReplication =
    zombieLogs.includes('stale epoch: zombie primary fenced') || zombieLogs.includes('fenced by peer epoch');
  const viaController = chaosLogs.includes('zombie billing primary demoted');
  cp.evidence.zombie = {
    response: { status: zr.status, code: zr.json.code },
    zombieState: zState,
    preventedBefore,
    preventedAfter,
    viaReplication,
    viaController,
    txOnPrimary: onPrimary.json.state,
  };
  const via = viaReplication ? 'réplica (STALE_EPOCH)' : viaController ? 'controller (demote)' : 'ninguna';
  cp.check(
    'ZOMBIE-1',
    'el zombi rechaza el cobro (409) y lo cerca el epoch',
    `${zr.status} ${zr.json.code} vía ${via}`,
    '409 vía réplica o controller',
    zr.status === 409 &&
      (zr.json.code === 'STALE_EPOCH' || zr.json.code === 'NOT_PRIMARY') &&
      (viaReplication || viaController),
  );
  cp.check(
    'ZOMBIE-2',
    'el cobro del zombi no existe en el primario real',
    onPrimary.json.state,
    'UNKNOWN_TX',
    onPrimary.json.state === 'UNKNOWN_TX',
  );
  cp.check(
    'ZOMBIE-3',
    'el zombi quedó PASSIVE con el epoch del nuevo primario',
    `${zState?.role} epoch ${zState?.epoch} (contador ${preventedBefore}→${preventedAfter})`,
    'PASSIVE con epoch ≥ el del controller',
    zState?.role === 'PASSIVE' && (zState?.epoch ?? 0) >= (await failoverState()).epoch,
  );

  const { value: final } = await waitFor(
    'ledgers idénticos al final',
    async () => {
      const [a, b] = await Promise.all([rep(1), rep(2)]);
      return a && b && a.fingerprint === b.fingerprint && a.lastLsn === b.lastLsn ? { a, b } : null;
    },
    15_000,
    200,
  );
  const lf2 = await ledger(other);
  cp.check(
    'FINAL',
    'ambos nodos con el mismo ledger; 0 duplicados',
    `${final.a.fingerprint}=${final.b.fingerprint} dup=${lf2.duplicateTxIds}`,
    'iguales, dup=0',
    lf2.duplicateTxIds === 0,
  );
}

void cp.run(main);
