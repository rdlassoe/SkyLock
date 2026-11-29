import { FakeClock, ProblemError } from '@skylock/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BillingNode, MemoryBillingStore, type BillingConfigLite, type PeerPort } from './node.js';
import type { Role } from './ledger.js';

class Pair {
  readonly clock = new FakeClock(1_700_000_000_000);
  readonly stores = { 1: new MemoryBillingStore(), 2: new MemoryBillingStore() };
  readonly nodes = new Map<number, BillingNode>();
  readonly down = new Set<number>();
  readonly fenced: string[] = [];

  constructor(private readonly overrides: Partial<BillingConfigLite> = {}) {}

  private peerOf(id: number): PeerPort {
    const other = id === 1 ? 2 : 1;
    return {
      replicate: async (msg) => {
        await Promise.resolve();
        const n = this.nodes.get(other);
        if (!n || this.down.has(other) || this.down.has(id))
          throw Object.assign(new Error('unreachable'), { code: 'ECONNREFUSED' });
        return n.onReplicate(structuredClone(msg));
      },
    };
  }

  async start(id: 1 | 2, initialRole: Role = id === 1 ? 'PRIMARY' : 'PASSIVE'): Promise<BillingNode> {
    const node = new BillingNode(
      {
        nodeId: id,
        initialRole,
        syncReplication: true,
        replicationTimeoutMs: 500,
        holdTtlMs: 30_000,
        heartbeatIntervalMs: 500,
        reaperIntervalMs: 1000,
        maxBatch: 200,
        ...this.overrides,
      },
      this.clock,
      this.stores[id],
      this.peerOf(id),
      {
        roleChanged: () => undefined,
        applied: () => undefined,
        doubleChargePrevented: (r) => this.fenced.push(r),
        lostEntries: () => undefined,
        replicationLag: () => undefined,
        warn: () => undefined,
      },
    );
    this.nodes.set(id, node);
    this.down.delete(id);
    await node.start();
    return node;
  }

  async kill(id: number): Promise<void> {
    const n = this.nodes.get(id);
    this.down.add(id);
    this.nodes.delete(id);
    await n?.stop();
  }

  node(id: number): BillingNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`node ${id} down`);
    return n;
  }

  async stopAll(): Promise<void> {
    for (const n of this.nodes.values()) await n.stop();
  }
}

let pair: Pair;
afterEach(async () => {
  await pair.stopAll();
});

async function boot(overrides: Partial<BillingConfigLite> = {}): Promise<{ p: BillingNode; s: BillingNode }> {
  pair = new Pair(overrides);
  const p = await pair.start(1);
  const s = await pair.start(2);
  return { p, s };
}

describe('replicación síncrona y RPO = 0 (RF-BILL-01)', () => {
  it('lo confirmado al cliente ya está en el pasivo', async () => {
    const { p, s } = await boot();
    const { auth } = await p.authorize('tx-1', 12_000);
    const { capture } = await p.capture(auth.authId);
    expect(s.lastLsn()).toBe(p.lastLsn());
    await pair.clock.advance(600); // heartbeat propaga commitLsn
    expect(s.ledger.receipts.get(capture.receiptId)?.payload.amountCents).toBe(12_000);
    expect(s.ledger.fingerprint()).toBe(p.ledger.fingerprint());
  });

  it('sin pasivo, el primario no confirma: 503 REPLICATION_UNAVAILABLE (tradeoff T2)', async () => {
    const { p } = await boot();
    await pair.kill(2);
    await expect(p.authorize('tx-x', 1000)).rejects.toMatchObject({ status: 503, code: 'REPLICATION_UNAVAILABLE' });
    expect(p.ledger.byTxId('tx-x')).toBeUndefined();
  });

  it('la entrada pendiente se confirma cuando vuelve el pasivo y el reintento es idempotente', async () => {
    const { p } = await boot();
    await pair.kill(2);
    await expect(p.authorize('tx-pend', 5000)).rejects.toBeInstanceOf(ProblemError);
    await pair.start(2);
    const retry = await p.authorize('tx-pend', 5000);
    expect(retry.replay).toBe(true);
    expect([...p.ledger.auths.values()].filter((a) => a.txId === 'tx-pend')).toHaveLength(1);
  });

  it('en modo async el primario confirma sin el pasivo (RPO > 0 medible)', async () => {
    const { p } = await boot({ syncReplication: false });
    await pair.kill(2);
    const r = await p.authorize('tx-async', 1000);
    expect(r.auth.status).toBe('HELD');
    expect(p.replicationState().lagLsn).toBeGreaterThan(0);
  });
});

describe('idempotencia y recibos (RF-BILL-04/06)', () => {
  it('authorize por txId devuelve la misma autorización; otro importe ⇒ 409', async () => {
    const { p } = await boot();
    const a = await p.authorize('tx-i', 3000);
    const b = await p.authorize('tx-i', 3000);
    expect(b).toEqual({ auth: a.auth, replay: true });
    await expect(p.authorize('tx-i', 9999)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSE' });
  });

  it('capturar dos veces ⇒ mismo recibo, una sola transacción', async () => {
    const { p } = await boot();
    const { auth } = await p.authorize('tx-c', 4500);
    const c1 = await p.capture(auth.authId);
    const c2 = await p.capture(auth.authId);
    expect(c2).toEqual({ capture: c1.capture, replay: true });
    expect(p.ledger.transactions.size).toBe(1);
    expect(p.ledger.audit()).toMatchObject({
      capturedCents: 4500,
      transactionsCents: 4500,
      receiptsCents: 4500,
      duplicateTxIds: 0,
    });
  });

  it('el recibo es verificable y detecta manipulación', async () => {
    const { p } = await boot();
    const { auth } = await p.authorize('tx-r', 7000);
    const { capture } = await p.capture(auth.authId);
    expect(p.verifyReceipt(capture.receiptId)?.valid).toBe(true);
    const r = p.ledger.receipts.get(capture.receiptId);
    if (r) r.payload.amountCents = 1;
    expect(p.verifyReceipt(capture.receiptId)?.valid).toBe(false);
  });

  it('refund compensa una captura; void anula un hold; ambos idempotentes', async () => {
    const { p } = await boot();
    const a = (await p.authorize('tx-v', 1000)).auth;
    expect((await p.void(a.authId, 'abort')).status).toBe('VOIDED');
    expect((await p.void(a.authId, 'abort')).status).toBe('VOIDED');
    await expect(p.capture(a.authId)).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
    const b = (await p.authorize('tx-f', 2000)).auth;
    await p.capture(b.authId);
    expect((await p.refund(b.authId, 'saga')).status).toBe('REFUNDED');
    expect((await p.refund(b.authId, 'saga')).status).toBe('REFUNDED');
    expect(p.ledger.audit()).toMatchObject({ capturedCents: 0, transactionsCents: 0, receiptsCents: 0 });
  });

  it('el pasivo rechaza escrituras con 409 NOT_PRIMARY', async () => {
    const { s } = await boot();
    await expect(s.authorize('tx-p', 1)).rejects.toMatchObject({ status: 409, code: 'NOT_PRIMARY' });
  });

  it('holds vencidos se anulan solos (RF-BILL-05)', async () => {
    const { p, s } = await boot({ holdTtlMs: 2000 });
    const { auth } = await p.authorize('tx-h', 1000);
    await pair.clock.advance(3500);
    expect(p.ledger.auths.get(auth.authId)?.status).toBe('EXPIRED');
    await pair.clock.advance(600);
    expect(s.ledger.auths.get(auth.authId)?.status).toBe('EXPIRED');
  });
});

describe('group commit (hallazgo F5)', () => {
  it('200 autorizaciones concurrentes se confirman en pocos lotes y sin duplicados', async () => {
    const { p, s } = await boot();
    const replicated: number[] = [];
    const orig = s.onReplicate.bind(s);
    s.onReplicate = async (m) => {
      if (m.entries.length > 0) replicated.push(m.entries.length);
      return orig(m);
    };
    const rs = await Promise.all(Array.from({ length: 200 }, (_, i) => p.authorize(`tx-g${i}`, 100 + i)));
    expect(new Set(rs.map((r) => r.auth.authId)).size).toBe(200);
    expect(p.ledger.auths.size).toBe(200);
    expect(replicated.length).toBeLessThan(20); // muy por debajo de una réplica por escritura
    expect(s.lastLsn()).toBe(p.lastLsn());
  });

  it('la misma clave en el mismo lote se difiere: dos authorize del mismo txId ⇒ un solo hold', async () => {
    const { p } = await boot();
    const [a, b] = await Promise.all([p.authorize('tx-dup', 500), p.authorize('tx-dup', 500)]);
    expect(a.auth.authId).toBe(b.auth.authId);
    expect([a.replay, b.replay].sort()).toEqual([false, true]);
    expect(p.ledger.auths.size).toBe(1);
  });
});

describe('escritura ambigua del WAL (R-27)', () => {
  it('el pasivo guarda la entrada pero la llamada falla: se realinea y al promoverlo sigue cobrando', async () => {
    const { p, s } = await boot();
    await p.authorize('tx-a1', 1000);
    // La BD del pasivo persiste el siguiente lote pero la respuesta no llega (timeout tras el commit).
    pair.stores[2].ambiguousNextAppend = true;
    await expect(p.authorize('tx-a2', 2000)).rejects.toMatchObject({ status: 503 });
    // Sin el arreglo, la memoria del pasivo quedaba por detrás del disco.
    expect(s.lastLsn()).toBe(pair.stores[2].entries.length);
    // Failover: el pasivo promovido no choca con LSN ya existentes y conserva lo recibido.
    await pair.kill(1);
    await s.promote(2);
    expect(s.ledger.byTxId('tx-a2')?.status).toBe('HELD');
    const r = await s.authorize('tx-a3', 3000);
    expect(r.auth.status).toBe('HELD');
    expect(pair.stores[2].entries.map((e) => e.lsn)).toEqual(pair.stores[2].entries.map((_, i) => i + 1));
  });

  it('el primario guarda su lote pero la llamada falla: el reintento con el mismo txId es idempotente', async () => {
    const { p } = await boot();
    pair.stores[1].ambiguousNextAppend = true;
    await expect(p.authorize('tx-b1', 1000)).rejects.toThrow('Query read timeout');
    const retry = await p.authorize('tx-b1', 1000);
    expect(retry.replay).toBe(true);
    expect((await p.authorize('tx-b2', 500)).auth.status).toBe('HELD');
    expect([...p.ledger.auths.values()].filter((a) => a.txId === 'tx-b1')).toHaveLength(1);
  });
});

describe('failover y fencing por epoch (RF-BILL-02/03/08)', () => {
  it('promote exige epoch mayor; el nuevo primario tiene todo lo confirmado', async () => {
    const { p, s } = await boot();
    const { auth } = await p.authorize('tx-f1', 1000);
    await p.capture(auth.authId);
    await pair.kill(1);
    await expect(s.promote(1)).rejects.toMatchObject({ code: 'STALE_EPOCH' });
    await s.promote(2);
    expect(s.role).toBe('PRIMARY');
    expect(s.ledger.byTxId('tx-f1')?.status).toBe('CAPTURED');
    expect(s.ledger.audit().capturedTxIds).toEqual(['tx-f1']);
    // Con el viejo primario cercado, el nuevo opera en solitario y sigue cobrando.
    expect(s.solo).toBe(true);
    expect((await s.authorize('tx-f2', 500)).auth.status).toBe('HELD');
  });

  it('el modo solitario termina cuando el peer vuelve y se pone al día', async () => {
    const { s } = await boot();
    await pair.kill(1);
    await s.promote(2);
    await s.authorize('tx-s1', 100);
    await pair.start(1);
    await pair.clock.advance(1200);
    expect(s.solo).toBe(false);
    await s.authorize('tx-s2', 200);
    expect(pair.node(1).lastLsn()).toBe(s.lastLsn());
  });

  it('el controller puede declarar caído al pasivo (enterSolo) y el primario sigue cobrando', async () => {
    const { p } = await boot();
    await pair.kill(2);
    await expect(p.authorize('tx-n', 1)).rejects.toMatchObject({ code: 'REPLICATION_UNAVAILABLE' });
    await expect(p.enterSolo(99)).rejects.toMatchObject({ code: 'STALE_EPOCH' });
    await p.enterSolo(1);
    expect((await p.authorize('tx-n', 1)).replay).toBe(true); // la entrada pendiente se confirmó
  });

  it('un primario zombi (epoch viejo) no puede cobrar: STALE_EPOCH y se degrada', async () => {
    const { p, s } = await boot();
    await p.authorize('tx-z0', 1000);
    // Partición: el controller da por muerto al primario y promueve al pasivo.
    pair.down.add(1);
    await s.promote(2);
    pair.down.delete(1);
    // El zombi aún se cree PRIMARY con epoch 1 e intenta cobrar.
    expect(p.role).toBe('PRIMARY');
    await expect(p.authorize('tx-zombie', 5000)).rejects.toMatchObject({ status: 409, code: 'STALE_EPOCH' });
    expect(p.role).toBe('PASSIVE');
    expect(p.epoch).toBe(2);
    expect(s.ledger.byTxId('tx-zombie')).toBeUndefined();
    expect(pair.fenced.some((r) => r.includes('stale epoch'))).toBe(true);
    // El nuevo primario descarta la entrada huérfana del zombi al replicar.
    await s.authorize('tx-new', 100);
    await pair.clock.advance(600); // en modo solitario el peer se pone al día por heartbeat
    expect(p.lastLsn()).toBe(s.lastLsn());
    expect(p.readWal(1).entries.some((e) => e.op.op === 'AUTHORIZE' && e.op.txId === 'tx-zombie')).toBe(false);
  });

  it('un nodo que reinicia vuelve SIEMPRE como PASSIVE y se pone al día', async () => {
    const { s } = await boot();
    await pair.node(1).authorize('tx-a', 100);
    await pair.kill(1);
    await s.promote(2);
    await s.authorize('tx-b', 200);
    const back = await pair.start(1); // INITIAL_ROLE=PRIMARY, pero ya tiene estado persistido
    expect(back.role).toBe('PASSIVE');
    await s.authorize('tx-c', 300);
    await pair.clock.advance(1200);
    expect(back.lastLsn()).toBe(s.lastLsn());
    expect(back.ledger.fingerprint()).toBe(s.ledger.fingerprint());
    await expect(back.authorize('tx-d', 1)).rejects.toMatchObject({ code: 'NOT_PRIMARY' });
  });

  it('primer arranque usa INITIAL_ROLE con epoch 1', async () => {
    const { p, s } = await boot();
    expect([p.role, p.epoch, s.role, s.epoch]).toEqual(['PRIMARY', 1, 'PASSIVE', 1]);
  });
});
