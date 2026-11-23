import { FakeClock, seededRng } from '@skylock/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { spreadStats } from './epidemic.js';
import { GossipNode, MemorySnapshotStore, type GossipTransport } from './gossip.js';
import { computePrice } from './price.js';
import { PricingState, isNewer, type StateOptions } from './records.js';

const params = { alpha: 0.5, beta: 0.3, surgeCap: 2.5 };
const opts: StateOptions = {
  maxClockSkewMs: 2000,
  demandWindowMs: 60_000,
  bucketMs: 5000,
  demandNormalizer: 100,
  price: params,
};

describe('fórmula de precio (RF-PRICE-04)', () => {
  it('base · (1 + α·occ² + β·demand), redondeo hacia arriba a 50 centavos', () => {
    expect(computePrice({ basePrice: 10_000, occupancy: 0, normalizedDemand: 0 }, params)).toBe(10_000);
    // 10000 · (1 + 0.5·0.25 + 0.3·0.5) = 12750
    expect(computePrice({ basePrice: 10_000, occupancy: 0.5, normalizedDemand: 0.5 }, params)).toBe(12_750);
    // 10001 · 1.125 = 11251.125 → 11300
    expect(computePrice({ basePrice: 10_001, occupancy: 0.5, normalizedDemand: 0 }, params)).toBe(11_300);
  });

  it('respeta piso = base y techo = 2.5× (sin redondear por encima del cap)', () => {
    expect(computePrice({ basePrice: 10_000, occupancy: 1, normalizedDemand: 1 }, params)).toBe(18_000);
    expect(computePrice({ basePrice: 10_000, occupancy: 1, normalizedDemand: 1 }, { ...params, alpha: 5 })).toBe(
      25_000,
    );
    expect(computePrice({ basePrice: 10_030, occupancy: 1, normalizedDemand: 1 }, { ...params, alpha: 5 })).toBe(
      25_050,
    );
    expect(computePrice({ basePrice: 10_000, occupancy: -3, normalizedDemand: Number.NaN }, params)).toBe(10_000);
  });

  it('nunca es negativo', () => {
    expect(computePrice({ basePrice: -500, occupancy: 1, normalizedDemand: 1 }, params)).toBe(0);
  });
});

describe('LWW (RF-PRICE-02/06)', () => {
  it('gana el updatedAt mayor; empate ⇒ desempate determinista por origen', () => {
    expect(isNewer({ updatedAt: 2, origin: '1' }, { updatedAt: 1, origin: '3' })).toBe(true);
    expect(isNewer({ updatedAt: 1, origin: '3' }, { updatedAt: 1, origin: '2' })).toBe(true);
    expect(isNewer({ updatedAt: 1, origin: '2' }, { updatedAt: 1, origin: '3' })).toBe(false);
  });

  it('un mensaje viejo no hace retroceder el precio', () => {
    const clock = new FakeClock(1_000_000);
    const a = new PricingState('1', clock, opts);
    const b = new PricingState('2', clock, opts);
    const old = a.rebase('EV', 'A', 10_000);
    void clock.advance(10);
    const fresh = b.rebase('EV', 'A', 15_000);
    a.merge([fresh]);
    const r = a.merge([old]);
    expect(r.ignoredOlder).toBe(1);
    expect(a.quote('EV', 'A')?.basePrice).toBe(15_000);
  });

  it('rechaza registros con updatedAt en el futuro (skew > 2 s)', () => {
    const clock = new FakeClock(1_000_000);
    const a = new PricingState('1', clock, opts);
    const r = a.merge([
      {
        kind: 'base',
        key: 'b|EV|A',
        eventId: 'EV',
        zone: 'A',
        basePrice: 1,
        updatedAt: 1_000_000 + 60_000,
        origin: '9',
        version: 1,
      },
    ]);
    expect(r.rejectedFuture).toBe(1);
    expect(a.quote('EV', 'A')).toBeNull();
  });

  it('la demanda es por origen: incrementos concurrentes en 3 réplicas no se pierden', () => {
    const clock = new FakeClock(1_000_000);
    const reps = ['1', '2', '3'].map((id) => new PricingState(id, clock, opts));
    reps[0]?.rebase('EV', 'A', 10_000);
    for (const r of reps) for (let i = 0; i < 7; i++) r.addDemand('EV', 'A', 1);
    for (const r of reps) for (const other of reps) r.merge(other.all());
    for (const r of reps) expect(r.demandOf('EV', 'A')).toBe(21);
  });

  it('la demanda decae fuera de la ventana de 60 s', async () => {
    const clock = new FakeClock(1_000_000);
    const s = new PricingState('1', clock, opts);
    s.rebase('EV', 'A', 10_000);
    s.addDemand('EV', 'A', 50);
    expect(s.quote('EV', 'A')?.currentPrice).toBe(11_500);
    await clock.advance(61_000);
    expect(s.demandOf('EV', 'A')).toBe(0);
    expect(s.quote('EV', 'A')?.currentPrice).toBe(10_000);
  });
});

// ── Clúster simulado ─────────────────────────────────────────────────────────

class SimGossip {
  readonly clock = new FakeClock(1_700_000_000_000);
  readonly nodes = new Map<string, GossipNode>();
  readonly snapshots = new Map<string, MemorySnapshotStore>();
  private readonly down = new Set<string>();
  private readonly cut = new Set<string>();
  private readonly rng = seededRng(7);

  constructor(readonly ids = ['1', '2', '3']) {
    for (const id of ids) this.snapshots.set(id, new MemorySnapshotStore());
  }

  private transport(from: string): GossipTransport {
    const target = (to: string): GossipNode => {
      const n = this.nodes.get(to);
      if (!n || this.down.has(to) || this.cut.has(`${from}>${to}`) || this.cut.has(`${to}>${from}`)) {
        throw Object.assign(new Error(`${from}->${to} unreachable`), { code: 'ECONNREFUSED' });
      }
      return n;
    };
    return {
      pull: async (to, msg) => target(to).onPull(structuredClone(msg)),
      push: async (to, msg) => target(to).onPush(structuredClone(msg)),
    };
  }

  async start(id: string): Promise<GossipNode> {
    const node = new GossipNode(
      {
        nodeId: id,
        peers: this.ids.filter((p) => p !== id),
        intervalMs: 500,
        fanout: 2,
        jitter: 0.2,
        rpcTimeoutMs: 400,
        staleAfterMs: 1500,
        snapshotIntervalMs: 1000,
      },
      new PricingState(id, this.clock, opts),
      this.clock,
      this.rng,
      this.transport(id),
      this.snapshots.get(id) as MemorySnapshotStore,
    );
    this.nodes.set(id, node);
    this.down.delete(id);
    await node.start();
    return node;
  }

  /** kill -9: sin guardar snapshot final (se conserva el último periódico). */
  kill(id: string): void {
    const n = this.nodes.get(id);
    this.down.add(id);
    this.nodes.delete(id);
    if (n) (n as unknown as { stopped: boolean }).stopped = true;
  }

  partition(a: string[], b: string[]): void {
    for (const x of a) for (const y of b) this.cut.add(`${x}>${y}`);
  }

  heal(): void {
    this.cut.clear();
  }

  node(id: string): GossipNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`node ${id} down`);
    return n;
  }

  live(ids = this.ids): GossipNode[] {
    return ids.flatMap((id) => (this.nodes.has(id) ? [this.node(id)] : []));
  }

  sameState(ids?: string[]): boolean {
    const hashes = new Set(this.live(ids).map((n) => n.state.digest().hash));
    return hashes.size === 1;
  }

  async runUntil(pred: () => boolean, maxMs: number, step = 25): Promise<number> {
    const t0 = this.clock.monotonicMs();
    while (!pred()) {
      if (this.clock.monotonicMs() - t0 > maxMs) throw new Error(`not converged within ${maxMs} ms`);
      await this.clock.advance(step);
    }
    return this.clock.monotonicMs() - t0;
  }

  async stopAll(): Promise<void> {
    for (const n of this.nodes.values()) await n.stop();
  }
}

let sim: SimGossip;

describe('gossip push-pull en 3 réplicas (RF-PRICE-01/03/06/07)', () => {
  afterEach(async () => {
    await sim.stopAll();
  });

  it('un cambio en la réplica 1 converge en < 3 s (≤ 6 rondas) y todas cotizan igual', async () => {
    sim = new SimGossip();
    for (const id of sim.ids) await sim.start(id);
    sim.node('1').state.rebase('EV', 'A', 10_000);
    const ms = await sim.runUntil(() => sim.sameState() && sim.live().every((n) => n.isConverged()), 3000);
    expect(ms).toBeLessThan(3000);
    expect(ms).toBeLessThanOrEqual(6 * 500 * 1.2);
    const prices = sim.live().map((n) => n.state.quote('EV', 'A')?.currentPrice);
    expect(new Set(prices)).toEqual(new Set([10_000]));
  });

  it('converge en < 3 s con una réplica caída; la caída se pone al día al volver (snapshot + gossip)', async () => {
    sim = new SimGossip();
    for (const id of sim.ids) await sim.start(id);
    sim.node('1').state.rebase('EV', 'A', 10_000);
    await sim.runUntil(() => sim.sameState(), 3000);
    await sim.clock.advance(1100); // deja que se tome un snapshot
    sim.kill('3');
    sim.node('2').state.rebase('EV', 'A', 12_000);
    sim.node('1').state.addDemand('EV', 'A', 10);
    const ms = await sim.runUntil(() => sim.sameState(['1', '2']) && sim.node('1').isConverged(), 3000);
    expect(ms).toBeLessThan(3000);
    const n3 = await sim.start('3');
    expect(n3.state.quote('EV', 'A')?.basePrice).toBe(10_000); // snapshot previo al crash
    await sim.runUntil(() => sim.sameState(), 3000);
    expect(n3.state.quote('EV', 'A')).toMatchObject({ basePrice: 12_000, demand: 10 });
  });

  it('una réplica aislada sirve su último estado con stale=true y al reconectar no pisa datos más nuevos', async () => {
    sim = new SimGossip();
    for (const id of sim.ids) await sim.start(id);
    sim.node('1').state.rebase('EV', 'A', 10_000);
    await sim.runUntil(() => sim.sameState(), 3000);
    sim.partition(['3'], ['1', '2']);
    sim.node('3').state.rebase('EV', 'A', 9_000); // escritura VIEJA (antes en el tiempo)
    await sim.clock.advance(100);
    sim.node('1').state.rebase('EV', 'A', 15_000); // escritura NUEVA en la mayoría
    await sim.runUntil(() => sim.node('3').isStale(), 3000);
    expect(sim.node('3').state.quote('EV', 'A')?.basePrice).toBe(9_000);
    expect(sim.node('3').isConverged()).toBe(false);
    sim.heal();
    await sim.runUntil(() => sim.sameState() && !sim.node('3').isStale(), 3000);
    for (const n of sim.live()) expect(n.state.quote('EV', 'A')?.basePrice).toBe(15_000);
  });

  it('demanda simultánea en las 3 réplicas: todas convergen al mismo total y precio', async () => {
    sim = new SimGossip();
    for (const id of sim.ids) await sim.start(id);
    sim.node('1').state.rebase('EV', 'A', 10_000);
    sim.node('2').state.setOccupancy('EV', 'A', 0.5, 40);
    for (const n of sim.live()) for (let i = 0; i < 10; i++) n.state.addDemand('EV', 'A', 1);
    await sim.runUntil(() => sim.sameState(), 3000);
    const quotes = sim.live().map((n) => n.state.quote('EV', 'A'));
    // 30/40 = 0.75 → 10000 · (1 + 0.125 + 0.225) = 13500
    for (const q of quotes) expect(q).toMatchObject({ demand: 30, normalizedDemand: 0.75, currentPrice: 13_500 });
  });

  it('arranca en frío sin líder: nadie es especial', async () => {
    sim = new SimGossip();
    for (const id of sim.ids) await sim.start(id);
    sim.node('3').state.rebase('EV', 'B', 5_000);
    sim.node('2').state.rebase('EV', 'A', 7_000);
    await sim.runUntil(() => sim.sameState(), 3000);
    expect(sim.node('1').state.zones('EV')).toEqual(['A', 'B']);
  });
});

describe('análisis estadístico de difusión (RF-PRICE-03)', () => {
  it('N=3, fanout=2, 20 % de pérdida: P(alcanzar a todos en ≤ 6 rondas) ≥ 0.99 (10 000 simulaciones)', () => {
    const s = spreadStats(3, 2, 0.2, 10_000, seededRng(2026));
    expect(s.pWithin[6]).toBeGreaterThanOrEqual(0.99);
    expect(s.pWithin[1]).toBeGreaterThan(0.9);
  });

  it('referencia: N=10, fanout=2 sin pérdida también alcanza ≤ 6 rondas con p ≥ 0.99', () => {
    const s = spreadStats(10, 2, 0, 5_000, seededRng(1));
    expect(s.pWithin[6]).toBeGreaterThanOrEqual(0.99);
  });
});
