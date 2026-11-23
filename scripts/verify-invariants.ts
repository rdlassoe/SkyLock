/**
 * Invariantes globales (§11), ejecutables en cualquier momento contra el stack real, solo con
 * las APIs de auditoría de los servicios (nunca leyendo sus bases de datos):
 *   I1  seats_sold <= capacity por evento                       (seat-lock /v1/audit/invariants)
 *   I2  ningún asiento con más de un lock activo                (seat-lock /v1/audit/invariants)
 *   I3  Σ capturado == Σ transacciones == Σ recibos, 0 txId duplicados (billing primario /v1/audit/ledger)
 *   I4  ninguna transacción no terminal con más de 30 s         (booking /v1/audit/summary)
 *   I5  todo COMMITTED tiene lock SOLD con el MISMO fencing token y cobro CAPTURED
 *       (booking × seat-lock × billing). Sin `--event` se auditan las 200 COMMITTED más recientes
 *       (límite de la API); con `--event <id>` (repetible), TODAS las del evento.
 * Uso: npx tsx scripts/verify-invariants.ts [--event <eventId> ...] → artifacts/invariants/<ts>.json
 */
import { Checkpoint, http, seatLockLeaderPort, tryHttp } from './lib/harness.js';

const BOOKING = 'http://localhost:7300';
const SEATLOCK = ['http://localhost:7001', 'http://localhost:7002', 'http://localhost:7003'];
const BILLING = ['http://localhost:7401', 'http://localhost:7402'];

interface Committed {
  txId: string;
  fencingToken: string | null;
}

const cp = new Checkpoint('invariants');

async function billingPrimary(): Promise<string> {
  for (const b of BILLING) {
    const r = await tryHttp<{ role: string }>('GET', `${b}/v1/replication/state`, undefined, 1500);
    if (r?.json.role === 'PRIMARY') return b;
  }
  throw new Error('no billing PRIMARY reachable');
}

async function committedTxs(events: string[]): Promise<{ scope: string; txs: Committed[] }> {
  if (events.length > 0) {
    const txs: Committed[] = [];
    for (const e of events) {
      const r = await http<{ committed: Committed[] }>(
        'GET',
        `${BOOKING}/v1/audit/summary?eventId=${encodeURIComponent(e)}`,
      );
      txs.push(...r.json.committed);
    }
    return { scope: `eventos ${events.join(', ')} (completo)`, txs };
  }
  const r = await http<{ transactionId: string }[]>('GET', `${BOOKING}/v1/reservations?state=COMMITTED&limit=200`);
  const txs: Committed[] = [];
  for (const s of r.json) {
    const d = await http<{ fencingToken: string | null }>('GET', `${BOOKING}/v1/reservations/${s.transactionId}`);
    txs.push({ txId: s.transactionId, fencingToken: d.json.fencingToken });
  }
  return { scope: '200 COMMITTED más recientes', txs };
}

async function main(): Promise<void> {
  const events: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--event' && argv[i + 1]) events.push(argv[++i] as string);

  // I1 + I2: cada réplica viva audita su estado aplicado.
  const audits = await Promise.all(
    SEATLOCK.map((u) =>
      tryHttp<{ nodeId: number; violations: number; details: unknown[]; appliedLsn: number }>(
        'GET',
        `${u}/v1/audit/invariants`,
        undefined,
        1500,
      ),
    ),
  );
  const live = audits.filter((a) => a !== null && a.status === 200).map((a) => a?.json);
  const seatViolations = live.reduce((s, a) => s + (a?.violations ?? 0), 0);
  cp.evidence.seatLock = live.map((a) => ({
    nodeId: a?.nodeId,
    appliedLsn: a?.appliedLsn,
    violations: a?.violations,
    details: a?.details,
  }));
  cp.check(
    'I1-I2',
    `sobreventa / doble lock en seat-lock (${live.length} réplicas auditadas)`,
    seatViolations,
    '0 y ≥ 2 réplicas',
    seatViolations === 0 && live.length >= 2,
  );

  // I3: ledger del primario.
  const primary = await billingPrimary();
  const ledger = (
    await http<{
      capturedCents: number;
      transactionsCents: number;
      receiptsCents: number;
      duplicateTxIds: number;
      capturedTxIds: string[];
    }>('GET', `${primary}/v1/audit/ledger`, undefined, {}, 5000)
  ).json;
  cp.evidence.billing = {
    primary,
    capturedCents: ledger.capturedCents,
    transactionsCents: ledger.transactionsCents,
    receiptsCents: ledger.receiptsCents,
    duplicateTxIds: ledger.duplicateTxIds,
    captured: ledger.capturedTxIds.length,
  };
  const balanced =
    ledger.capturedCents === ledger.transactionsCents && ledger.transactionsCents === ledger.receiptsCents;
  cp.check(
    'I3',
    'Σ capturado = Σ transacciones = Σ recibos; 0 txId duplicados',
    `${ledger.capturedCents}/${ledger.transactionsCents}/${ledger.receiptsCents} · dup ${ledger.duplicateTxIds}`,
    'iguales · dup 0',
    balanced && ledger.duplicateTxIds === 0,
  );

  // I4: transacciones estancadas.
  const summary = (
    await http<{ byState: Record<string, number>; nonTerminalOlderThan30s: number }>(
      'GET',
      `${BOOKING}/v1/audit/summary`,
    )
  ).json;
  cp.evidence.booking = summary;
  cp.check(
    'I4',
    'transacciones no terminales con más de 30 s (in-doubt crónico)',
    summary.nonTerminalOlderThan30s,
    '0',
    summary.nonTerminalOlderThan30s === 0,
  );

  // I5: COMMITTED ⇒ SOLD (mismo fencing token) y CAPTURED.
  const { scope, txs } = await committedTxs(events);
  const leader = await seatLockLeaderPort();
  const captured = new Set(ledger.capturedTxIds);
  const bad: { txId: string; seat: string; fencingOk: boolean; billing: boolean }[] = [];
  for (const t of txs) {
    const s = (
      await http<{ state: string; fencingToken: string | null }>(
        'GET',
        `http://localhost:${leader}/internal/tx/${t.txId}`,
      )
    ).json;
    const fencingOk = s.fencingToken === t.fencingToken;
    const billing = captured.has(t.txId);
    if (s.state !== 'SOLD' || !fencingOk || !billing) bad.push({ txId: t.txId, seat: s.state, fencingOk, billing });
  }
  cp.evidence.i5 = { scope, audited: txs.length, bad: bad.slice(0, 20) };
  cp.check(
    'I5',
    `COMMITTED ⇒ SOLD con el mismo fencing token y CAPTURED (${scope})`,
    `${bad.length} de ${txs.length} incoherentes`,
    '0',
    bad.length === 0 && txs.length > 0,
  );
}

void cp.run(main);
