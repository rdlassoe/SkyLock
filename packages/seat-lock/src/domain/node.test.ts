import { ProblemError } from '@skylock/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { NotLeaderError, takeEntries, type SeatLockNode, type WriteResult } from './node.js';
import { SimCluster } from './sim.js';
import type { LogEntry, SeatSeed } from './types.js';

const seats = (n: number): SeatSeed[] =>
  Array.from({ length: n }, (_, i) => ({ seatId: `EV1:A:${i + 1}`, seatNumber: `${i + 1}A`, zone: 'A' }));

let cluster: SimCluster;

afterEach(async () => {
  await cluster.stopAll();
});

async function boot(overrides = {}, seed = 42): Promise<SeatLockNode> {
  cluster = new SimCluster([1, 2, 3], overrides, seed);
  await cluster.startAll();
  await cluster.runUntil(() => cluster.leaders().length === 1 && followersAgree(), 5000);
  return cluster.leaders()[0] as SeatLockNode;
}

function followersAgree(): boolean {
  const leader = cluster.leaders()[0];
  return (
    !!leader &&
    [...cluster.nodes.values()].every(
      (n) => n === leader || (n.role === 'FOLLOWER' && n.leaderId === leader.cfg.nodeId),
    )
  );
}

/** Lanza la escritura y avanza el reloj simulado hasta que se resuelva. */
async function write(node: SeatLockNode, req: Parameters<SeatLockNode['submit']>[0]): Promise<WriteResult> {
  let settled = false;
  const p = node.submit(req);
  // Se marca como observada ya; el llamador la vuelve a esperar (y ve el rechazo) al final.
  p.then(
    () => (settled = true),
    () => (settled = true),
  );
  await cluster.runUntil(() => settled, 5000, 10);
  return p;
}

async function seed(leader: SeatLockNode, n = 10): Promise<void> {
  await write(leader, { kind: 'create_event', eventId: 'EV1', name: 'Vuelo 101', seats: seats(n) });
}

function txOf(r: WriteResult) {
  if (r.kind !== 'tx') throw new Error(`expected tx result, got ${r.kind}`);
  return r.tx;
}

describe('Bully con activación por quórum (RF-SEAT-01/03)', () => {
  it('en frío elige al nodo de mayor ID con mensajes ELECTION/OK/COORDINATOR explícitos', async () => {
    const leader = await boot();
    expect(leader.cfg.nodeId).toBe(3);
    expect(leader.term).toBeGreaterThanOrEqual(1);
    const types = new Set(cluster.bullyLog.map((m) => m.type));
    for (const t of ['ELECTION', 'OK', 'COORDINATOR', 'ACK']) expect(types).toContain(t);
    // Bully: los nodos 1 y 2 enviaron ELECTION a IDs mayores y recibieron OK.
    expect(cluster.bullyLog.some((m) => m.type === 'OK' && m.from === 3)).toBe(true);
  });

  it('al morir el líder, el siguiente ID mayor gana con term mayor en < 5 s (RF-SEAT-07)', async () => {
    const leader = await boot();
    const term0 = leader.term;
    await seed(leader);
    await cluster.kill(3);
    const elapsed = await cluster.runUntil(() => cluster.leaders().length === 1, 5000);
    const next = cluster.leaders()[0] as SeatLockNode;
    expect(next.cfg.nodeId).toBe(2);
    expect(next.term).toBeGreaterThan(term0);
    expect(elapsed).toBeLessThan(5000);
    // Detección (3 × 200 ms) + timeout de elección (300–600 ms) + ronda de ACKs.
    expect(elapsed).toBeLessThan(2000);
    expect(next.committed.events.has('EV1')).toBe(true);
  });

  it('el nodo de mayor ID que vuelve recupera el liderazgo (bully) con el log completo', async () => {
    const leader = await boot();
    await seed(leader);
    await cluster.kill(3);
    await cluster.runUntil(() => cluster.leaders()[0]?.cfg.nodeId === 2, 5000);
    const r = txOf(
      await write(cluster.node(2), { kind: 'lock', txId: 'tx-during-outage', eventId: 'EV1', seatIds: ['EV1:A:1'] }),
    );
    await cluster.startNode(3);
    await cluster.runUntil(() => cluster.leaders()[0]?.cfg.nodeId === 3 && followersAgree(), 5000);
    const n3 = cluster.node(3);
    // Catch-up desde el quórum: el lock confirmado durante su ausencia no se pierde.
    expect(n3.txView('tx-during-outage')).toMatchObject({ state: 'LOCKED', fencingToken: r.fencingToken });
    expect(n3.term).toBeGreaterThan(cluster.node(2).term - 1);
  });

  it('con BULLY_PREEMPT=false el nodo que vuelve se une como seguidor', async () => {
    const leader = await boot({ bullyPreempt: false });
    expect(leader.cfg.nodeId).toBe(3);
    await cluster.kill(3);
    await cluster.runUntil(() => cluster.leaders()[0]?.cfg.nodeId === 2, 5000);
    await cluster.startNode(3);
    await cluster.run(3000);
    expect(cluster.leaders().map((n) => n.cfg.nodeId)).toEqual([2]);
    expect(cluster.node(3).role).toBe('FOLLOWER');
  });

  it('nunca hay dos líderes en el mismo term (100 semillas, fallos aleatorios)', async () => {
    for (let s = 1; s <= 100; s++) {
      cluster = new SimCluster([1, 2, 3], {}, s);
      await cluster.startAll();
      const leadersByTerm = new Map<number, Set<number>>();
      const record = () => {
        for (const n of cluster.leaders()) {
          const set = leadersByTerm.get(n.term) ?? new Set<number>();
          set.add(n.cfg.nodeId);
          leadersByTerm.set(n.term, set);
        }
      };
      for (let step = 0; step < 40; step++) {
        await cluster.clock.advance(100);
        record();
        if (step === 15) await cluster.kill(3);
        if (step === 22) cluster.partition([1], [2]);
        if (step === 30) {
          cluster.heal();
          await cluster.startNode(3);
        }
      }
      for (const [term, ids] of leadersByTerm) expect(ids.size, `seed ${s} term ${term}`).toBe(1);
      await cluster.stopAll();
    }
  });
});

describe('Particiones: sin split-brain (RF-SEAT-03, CH-02/CH-10)', () => {
  it('el líder en minoría pasa a READ_ONLY y rechaza escrituras con 503', async () => {
    const leader = await boot();
    await seed(leader);
    cluster.partition([3], [1, 2]);
    await cluster.runUntil(() => cluster.node(3).role === 'READ_ONLY' && cluster.node(2).role === 'LEADER', 5000);
    await expect(
      cluster.node(3).submit({ kind: 'lock', txId: 'tx-minority', eventId: 'EV1', seatIds: ['EV1:A:2'] }),
    ).rejects.toMatchObject({ status: 503, code: 'NOT_ENOUGH_REPLICAS' });
    // La mayoría sigue escribiendo.
    const ok = txOf(
      await write(cluster.node(2), { kind: 'lock', txId: 'tx-majority', eventId: 'EV1', seatIds: ['EV1:A:2'] }),
    );
    expect(ok.state).toBe('LOCKED');
  });

  it('un nodo aislado nunca se declara líder mientras dure la partición (muestreo cada 25 ms)', async () => {
    const leader = await boot();
    await seed(leader);
    cluster.partition([3], [1, 2]);
    await cluster.runUntil(() => cluster.node(3).role !== 'LEADER', 2000, 25);
    const rolesOf3 = new Set<string>();
    for (let t = 0; t < 6000; t += 25) {
      await cluster.clock.advance(25);
      rolesOf3.add(cluster.node(3).role);
      // Además, en ningún instante hay dos líderes que se crean vigentes.
      expect(cluster.leaders().length).toBeLessThanOrEqual(1);
    }
    expect(rolesOf3.has('LEADER')).toBe(false);
    expect(rolesOf3.has('READ_ONLY')).toBe(true);
  });

  it('al sanar converge a un único líder con un único log', async () => {
    const leader = await boot();
    await seed(leader);
    cluster.partition([3], [1, 2]);
    await cluster.runUntil(() => cluster.node(2).role === 'LEADER', 5000);
    await write(cluster.node(2), { kind: 'lock', txId: 'tx-p', eventId: 'EV1', seatIds: ['EV1:A:3'] });
    cluster.heal();
    await cluster.runUntil(() => cluster.leaders().length === 1 && followersAgree(), 5000);
    await cluster.run(1000);
    const lsns = [...cluster.nodes.values()].map((n) => n.commitLsn);
    expect(new Set(lsns).size).toBe(1);
    for (const n of cluster.nodes.values()) expect(n.txView('tx-p').state).toBe('LOCKED');
  });

  it('un líder obsoleto no puede confirmar: sus AppendEntries reciben STALE_TERM', async () => {
    const leader = await boot();
    await seed(leader);
    cluster.partition([3], [1, 2]);
    await cluster.runUntil(() => cluster.node(2).role === 'LEADER', 5000);
    const reply = await cluster.node(1).onReplicate({
      leaderId: 3,
      term: leader.term,
      prevLsn: 0,
      prevTerm: 0,
      entries: [],
      commitLsn: 0,
    });
    expect(reply).toMatchObject({ ack: false, reason: 'STALE_TERM' });
  });

  it('sin quórum, una escritura en curso falla con 503 (resultado incierto) y el líder se degrada', async () => {
    const leader = await boot();
    await seed(leader);
    await cluster.kill(1);
    await cluster.kill(2);
    const p = leader.submit({ kind: 'lock', txId: 'tx-q', eventId: 'EV1', seatIds: ['EV1:A:4'] });
    const outcome = p.then(
      () => 'ok',
      (e: unknown) => e,
    );
    await cluster.run(1500);
    expect(await outcome).toMatchObject({ status: 503, code: 'NOT_ENOUGH_REPLICAS', retryable: true });
    expect(leader.role).toBe('READ_ONLY');
  });
});

describe('Exclusión mutua, idempotencia y fencing (RF-SEAT-04/05/06/09)', () => {
  it('500 peticiones concurrentes por el mismo asiento ⇒ exactamente 1 éxito y 499 SEAT_TAKEN', async () => {
    const leader = await boot();
    await seed(leader);
    const attempts = Array.from({ length: 500 }, (_, i) =>
      leader.submit({ kind: 'lock', txId: `tx-${i}`, eventId: 'EV1', seatIds: ['EV1:A:7'] }).then(
        (r) => ({ ok: true as const, r }),
        (e: unknown) => ({ ok: false as const, e }),
      ),
    );
    let done = 0;
    void Promise.all(attempts).then(() => (done = 1));
    await cluster.runUntil(() => done === 1, 5000, 10);
    const results = await Promise.all(attempts);
    const wins = results.filter((x) => x.ok);
    const conflicts = results.filter((x) => !x.ok && x.e instanceof ProblemError && x.e.code === 'SEAT_TAKEN');
    expect(wins).toHaveLength(1);
    expect(conflicts).toHaveLength(499);
    await cluster.run(1200);
    for (const n of cluster.nodes.values()) {
      expect(n.committed.seats.get('EV1:A:7')?.status).toBe('LOCKED');
      expect(n.invariants().violations).toEqual([]);
    }
  });

  it('regresión F5: asiento liberado y DOS locks en el mismo lote ⇒ exactamente uno gana (sin anomalías)', async () => {
    const leader = await boot();
    await seed(leader);
    await write(leader, { kind: 'lock', txId: 'tx-owner', eventId: 'EV1', seatIds: ['EV1:A:6'] });
    // El release arranca un lote; los dos locks quedan encolados y se planifican JUNTOS en el siguiente.
    const ps = [
      leader.submit({ kind: 'release', txId: 'tx-owner', fencingToken: null, reason: 'abort' }),
      leader.submit({ kind: 'lock', txId: 'tx-a', eventId: 'EV1', seatIds: ['EV1:A:6'] }),
      leader.submit({ kind: 'lock', txId: 'tx-b', eventId: 'EV1', seatIds: ['EV1:A:6'] }),
    ].map((p) =>
      p.then(
        (r) => ({ ok: true as const, r }),
        (e: unknown) => ({ ok: false as const, e }),
      ),
    );
    let done = false;
    void Promise.all(ps).then(() => (done = true));
    await cluster.runUntil(() => done, 5000, 10);
    const [, a, b] = await Promise.all(ps);
    const wins = [a, b].filter((x) => x?.ok && x.r.kind === 'tx' && x.r.tx.state === 'LOCKED');
    const taken = [a, b].filter((x) => x && !x.ok && x.e instanceof ProblemError && x.e.code === 'SEAT_TAKEN');
    expect(wins).toHaveLength(1);
    expect(taken).toHaveLength(1);
    // Ninguna respuesta exitosa puede llevar un token nulo.
    for (const w of wins) if (w?.ok && w.r.kind === 'tx') expect(w.r.tx.fencingToken).not.toBeNull();
  });

  it('el mismo txId nunca produce un segundo lock; con otros asientos ⇒ IDEMPOTENCY_KEY_REUSE', async () => {
    const leader = await boot();
    await seed(leader);
    const a = txOf(
      await write(leader, { kind: 'lock', txId: 'tx-i', eventId: 'EV1', seatIds: ['EV1:A:1', 'EV1:A:2'] }),
    );
    const b = txOf(
      await write(leader, { kind: 'lock', txId: 'tx-i', eventId: 'EV1', seatIds: ['EV1:A:2', 'EV1:A:1'] }),
    );
    expect(b).toEqual(a);
    await expect(
      write(leader, { kind: 'lock', txId: 'tx-i', eventId: 'EV1', seatIds: ['EV1:A:3'] }),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSE',
    });
    expect([...leader.committed.txs.keys()].filter((k) => k === 'tx-i')).toHaveLength(1);
  });

  it('multi-asiento es todo o nada', async () => {
    const leader = await boot();
    await seed(leader);
    await write(leader, { kind: 'lock', txId: 'tx-x', eventId: 'EV1', seatIds: ['EV1:A:5'] });
    await expect(
      write(leader, { kind: 'lock', txId: 'tx-y', eventId: 'EV1', seatIds: ['EV1:A:4', 'EV1:A:5', 'EV1:A:6'] }),
    ).rejects.toMatchObject({ code: 'SEAT_TAKEN' });
    expect(leader.committed.seats.get('EV1:A:4')?.status).toBe('AVAILABLE');
    expect(leader.committed.seats.get('EV1:A:6')?.status).toBe('AVAILABLE');
  });

  it('fencing tokens crecen entre términos y un token viejo no confirma tras re-elección + expiración', async () => {
    const leader = await boot({ defaultLockTtlMs: 2000 });
    await seed(leader);
    const old = txOf(await write(leader, { kind: 'lock', txId: 'tx-old', eventId: 'EV1', seatIds: ['EV1:A:8'] }));
    await cluster.kill(3);
    await cluster.runUntil(() => cluster.leaders()[0]?.cfg.nodeId === 2, 5000);
    const n2 = cluster.node(2);
    // El reaper del NUEVO líder libera el lock vencido.
    await cluster.runUntil(() => n2.committed.txs.get('tx-old')?.state === 'EXPIRED', 5000);
    const fresh = txOf(await write(n2, { kind: 'lock', txId: 'tx-new', eventId: 'EV1', seatIds: ['EV1:A:8'] }));
    expect(BigInt(fresh.fencingToken ?? '0')).toBeGreaterThan(BigInt(old.fencingToken ?? '0'));
    await expect(
      write(n2, { kind: 'confirm', txId: 'tx-old', fencingToken: old.fencingToken ?? '' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'STALE_FENCING_TOKEN',
    });
    await expect(
      write(n2, { kind: 'confirm', txId: 'tx-new', fencingToken: old.fencingToken ?? '' }),
    ).rejects.toMatchObject({
      code: 'STALE_FENCING_TOKEN',
    });
    const sold = txOf(await write(n2, { kind: 'confirm', txId: 'tx-new', fencingToken: fresh.fencingToken ?? '' }));
    expect(sold.state).toBe('SOLD');
  });

  it('renew extiende el lease; release y compensate son idempotentes', async () => {
    const leader = await boot();
    await seed(leader);
    const t = txOf(await write(leader, { kind: 'lock', txId: 'tx-r', eventId: 'EV1', seatIds: ['EV1:A:9'] }));
    await cluster.run(1000);
    const renewed = txOf(
      await write(leader, { kind: 'renew', txId: 'tx-r', fencingToken: t.fencingToken ?? '', ttlMs: 10_000 }),
    );
    expect(renewed.expiresAt ?? 0).toBeGreaterThan(t.expiresAt ?? 0);
    const rel1 = txOf(
      await write(leader, { kind: 'release', txId: 'tx-r', fencingToken: t.fencingToken, reason: 'abort' }),
    );
    const rel2 = txOf(await write(leader, { kind: 'release', txId: 'tx-r', fencingToken: null, reason: 'abort' }));
    expect(rel1.state).toBe('RELEASED');
    expect(rel2.state).toBe('RELEASED');
    expect(txOf(await write(leader, { kind: 'release', txId: 'never', fencingToken: null, reason: 'x' })).state).toBe(
      'UNKNOWN_TX',
    );
    const s = txOf(await write(leader, { kind: 'lock', txId: 'tx-s', eventId: 'EV1', seatIds: ['EV1:A:9'] }));
    await write(leader, { kind: 'confirm', txId: 'tx-s', fencingToken: s.fencingToken ?? '' });
    await expect(
      write(leader, { kind: 'release', txId: 'tx-s', fencingToken: s.fencingToken, reason: 'x' }),
    ).rejects.toBeInstanceOf(ProblemError);
    const c1 = txOf(
      await write(leader, { kind: 'compensate', txId: 'tx-s', fencingToken: s.fencingToken ?? '', reason: 'saga' }),
    );
    const c2 = txOf(
      await write(leader, { kind: 'compensate', txId: 'tx-s', fencingToken: s.fencingToken ?? '', reason: 'saga' }),
    );
    expect([c1.state, c2.state]).toEqual(['COMPENSATED', 'COMPENSATED']);
    expect(leader.committed.seats.get('EV1:A:9')?.status).toBe('AVAILABLE');
  });

  it('el reaper del líder expira locks vencidos y lo replica', async () => {
    const leader = await boot({ defaultLockTtlMs: 1500 });
    await seed(leader);
    await write(leader, { kind: 'lock', txId: 'tx-e', eventId: 'EV1', seatIds: ['EV1:A:10'] });
    await cluster.run(2500);
    for (const n of cluster.nodes.values()) {
      expect(n.committed.txs.get('tx-e')?.state).toBe('EXPIRED');
      expect(n.committed.seats.get('EV1:A:10')?.status).toBe('AVAILABLE');
    }
  });

  it('un seguidor redirige escrituras al líder (307)', async () => {
    const leader = await boot();
    await seed(leader);
    await expect(
      cluster.node(1).submit({ kind: 'lock', txId: 't', eventId: 'EV1', seatIds: ['EV1:A:1'] }),
    ).rejects.toBeInstanceOf(NotLeaderError);
  });
});

describe('Durabilidad y recuperación', () => {
  it('un nodo que estuvo caído se pone al día por AppendEntries', async () => {
    const leader = await boot();
    await seed(leader);
    await cluster.kill(1);
    for (let i = 1; i <= 5; i++)
      await write(leader, { kind: 'lock', txId: `tx-c${i}`, eventId: 'EV1', seatIds: [`EV1:A:${i}`] });
    await cluster.startNode(1);
    await cluster.runUntil(() => cluster.node(1).commitLsn === leader.commitLsn, 5000);
    expect(cluster.node(1).txView('tx-c5').state).toBe('LOCKED');
  });

  it('tras reinicio total, el estado se reconstruye desde el log durable', async () => {
    const leader = await boot();
    await seed(leader);
    const t = txOf(await write(leader, { kind: 'lock', txId: 'tx-d', eventId: 'EV1', seatIds: ['EV1:A:2'] }));
    await cluster.run(500);
    for (const id of [1, 2, 3]) await cluster.kill(id);
    for (const id of [1, 2, 3]) await cluster.startNode(id);
    await cluster.runUntil(() => cluster.leaders().length === 1 && followersAgree(), 5000);
    await cluster.run(500);
    expect(cluster.leaders()[0]?.txView('tx-d')).toMatchObject({ state: 'LOCKED', fencingToken: t.fencingToken });
  });

  it('backpressure: cola llena ⇒ 429 con Retry-After', async () => {
    const leader = await boot({ queueMax: 5 });
    await seed(leader);
    const ps = Array.from({ length: 10 }, (_, i) =>
      leader
        .submit({ kind: 'lock', txId: `b${i}`, eventId: 'EV1', seatIds: [`EV1:A:${(i % 10) + 1}`] })
        .catch((e: unknown) => e),
    );
    await cluster.run(1500);
    const errors = (await Promise.all(ps)).filter((x) => x instanceof ProblemError && x.code === 'BACKPRESSURE');
    expect(errors.length).toBeGreaterThan(0);
    expect((errors[0] as ProblemError).retryAfterMs).toBeGreaterThan(0);
  });
});

describe('AppendEntries acotado por bytes (hallazgo F10, R-20)', () => {
  const ev = (lsn: number, n: number): LogEntry => ({
    lsn,
    term: 1,
    cmd: { op: 'CREATE_EVENT', eventId: `E${lsn}`, name: 'x', seats: seats(n) },
  });
  const small = (lsn: number): LogEntry => ({ lsn, term: 1, cmd: { op: 'NOOP' } });

  it('corta el lote al superar el presupuesto de bytes', () => {
    const log = [ev(1, 2000), ev(2, 2000), ev(3, 2000)];
    const one = JSON.stringify(log[0]).length;
    const out = takeEntries(log, 0, 500, Math.floor(one * 1.5));
    expect(out.map((e) => e.lsn)).toEqual([1]);
  });

  it('siempre incluye al menos una entrada aunque supere el presupuesto (progreso garantizado)', () => {
    const log = [ev(1, 5000)];
    expect(takeEntries(log, 0, 500, 1024).map((e) => e.lsn)).toEqual([1]);
  });

  it('entradas pequeñas: limita por número como antes', () => {
    const log = Array.from({ length: 700 }, (_, i) => small(i + 1));
    expect(takeEntries(log, 0, 500, 10 * 1024 * 1024)).toHaveLength(500);
    expect(takeEntries(log, 650, 500, 10 * 1024 * 1024)).toHaveLength(50);
  });
});

describe('respuesta de una escritura sobrescrita por un líder nuevo (regresión final, CH-07)', () => {
  it('un CONFIRM cuyo append termina tras perder el liderazgo nunca responde éxito sin quedar SOLD', async () => {
    const leader = await boot();
    await seed(leader);
    const id = leader.cfg.nodeId;
    const lock = txOf(await write(leader, { kind: 'lock', txId: 'tx-race', eventId: 'EV1', seatIds: ['EV1:A:1'] }));

    // El append del CONFIRM en el líder es lento (p. ej. nodo estrangulado a 0.05 CPU): mientras
    // tanto el líder queda aislado, pierde el lease y la mayoría elige otro líder.
    const store = cluster.stores.get(id);
    if (!store) throw new Error('no store');
    const original = store.append.bind(store);
    let slow = true;
    store.append = async (entries) => {
      if (slow) {
        slow = false;
        await cluster.clock.sleep(3000);
      }
      return original(entries);
    };
    const res: { outcome: 'pending' | 'ok' | 'rejected'; state: string | null } = { outcome: 'pending', state: null };
    leader.submit({ kind: 'confirm', txId: 'tx-race', fencingToken: lock.fencingToken as string }).then(
      (r) => {
        res.outcome = 'ok';
        res.state = r.kind === 'tx' ? r.tx.state : null;
      },
      () => (res.outcome = 'rejected'),
    );
    const others = cluster.ids.filter((x) => x !== id);
    cluster.partition([id], others);
    await cluster.runUntil(() => others.some((x) => cluster.node(x).role === 'LEADER'), 5000);
    // Se sana ANTES de que termine el append lento: el viejo líder, ya seguidor, recibe las entradas
    // (y el commit) del nuevo término — su NOOP ocupa la misma LSN que el CONFIRM.
    cluster.heal();
    await cluster.runUntil(() => cluster.leaders().length === 1 && followersAgree(), 8000);
    await cluster.run(2000);

    const finalState = cluster.leaders()[0]?.txView('tx-race').state;
    // Propiedad: si el cliente recibió éxito, la venta tiene que existir en el estado confirmado.
    if (res.outcome === 'ok') expect(res.state).toBe('SOLD');
    if (res.outcome === 'ok') expect(finalState).toBe('SOLD');
    expect(res.outcome).not.toBe('pending');
  });
});
