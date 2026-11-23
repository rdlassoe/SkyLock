import { FakeClock, seededRng, type Rng } from '@skylock/shared';
import { SeatLockNode, type NodeConfig, type NodeObserver } from './node.js';
import { MemoryLogStore, type PeerTransport } from './ports.js';
import type { NodeId } from './types.js';

/** Error de transporte simulado (equivale a ECONNREFUSED: nodo caído o enlace cortado por Toxiproxy). */
export class SimNetworkError extends Error {
  readonly code = 'ECONNREFUSED';
}

export interface BullyRecord {
  type: string;
  from: NodeId;
  to: NodeId | 'all';
  term: number;
  at: number;
}

/**
 * Clúster de 3 réplicas en memoria con reloj y RNG deterministas. Permite matar/revivir nodos
 * (conservando su almacenamiento durable) y cortar enlaces dirigidos, igual que Toxiproxy.
 */
export class SimCluster {
  readonly clock = new FakeClock(1_700_000_000_000);
  readonly nodes = new Map<NodeId, SeatLockNode>();
  readonly stores = new Map<NodeId, MemoryLogStore>();
  readonly bullyLog: BullyRecord[] = [];
  readonly leaderElections: { leaderId: NodeId; term: number; at: number }[] = [];
  private readonly down = new Set<NodeId>();
  private readonly cut = new Set<string>();
  private readonly rng: Rng;

  constructor(
    readonly ids: NodeId[] = [1, 2, 3],
    private readonly overrides: Partial<NodeConfig> = {},
    seed = 42,
  ) {
    this.rng = seededRng(seed);
    for (const id of ids) this.stores.set(id, new MemoryLogStore());
  }

  config(id: NodeId): NodeConfig {
    return {
      nodeId: id,
      peers: this.ids.filter((p) => p !== id),
      quorum: Math.floor(this.ids.length / 2) + 1,
      heartbeatIntervalMs: 200,
      heartbeatMisses: 3,
      leaderLeaseMs: 500,
      electionTimeoutMinMs: 300,
      electionTimeoutMaxMs: 600,
      bullyPreempt: true,
      replicationTimeoutMs: 1000,
      rpcTimeoutMs: 400,
      queueMax: 10_000,
      maxBatch: 200,
      defaultLockTtlMs: 10_000,
      reaperIntervalMs: 500,
      invariantIntervalMs: 1000,
      ...this.overrides,
    };
  }

  private transportFor(from: NodeId): PeerTransport {
    const target = (to: NodeId): SeatLockNode => {
      const node = this.nodes.get(to);
      if (!node || this.down.has(to) || this.down.has(from) || this.cut.has(`${from}>${to}`)) {
        throw new SimNetworkError(`${from} -> ${to} unreachable`);
      }
      return node;
    };
    // Un salto de red real nunca es síncrono: cedemos el turno para que se intercalen eventos.
    const hop = async (): Promise<void> => {
      await Promise.resolve();
    };
    const back = (to: NodeId): void => {
      if (this.down.has(to) || this.down.has(from) || this.cut.has(`${to}>${from}`)) {
        throw new SimNetworkError(`${to} -> ${from} reply lost`);
      }
    };
    return {
      election: async (to, msg) => {
        await hop();
        const r = target(to).onElection(msg);
        back(to);
        return r;
      },
      coordinator: async (to, msg) => {
        await hop();
        const r = await target(to).onCoordinator(msg);
        back(to);
        return r;
      },
      replicate: async (to, msg) => {
        await hop();
        const r = await target(to).onReplicate(msg);
        back(to);
        return r;
      },
      readLog: async (to, fromLsn) => {
        await hop();
        const r = target(to).readLogFrom(fromLsn);
        back(to);
        return r;
      },
    };
  }

  private observer(id: NodeId): NodeObserver {
    return {
      bully: (m) => this.bullyLog.push({ ...m, at: this.clock.monotonicMs() }),
      roleChanged: () => undefined,
      electionStarted: () => undefined,
      leaderElected: (i) =>
        this.leaderElections.push({ leaderId: i.leaderId, term: i.term, at: this.clock.monotonicMs() }),
      applied: () => undefined,
      invariantViolations: (v) => {
        throw new Error(`node ${id} invariant violations: ${v.join('; ')}`);
      },
      queueDepth: () => undefined,
      warn: () => undefined,
    };
  }

  async startNode(id: NodeId): Promise<SeatLockNode> {
    const store = this.stores.get(id);
    if (!store) throw new Error(`unknown node ${id}`);
    const node = new SeatLockNode(
      this.config(id),
      this.clock,
      this.rng,
      store,
      this.transportFor(id),
      this.observer(id),
    );
    this.nodes.set(id, node);
    this.down.delete(id);
    await node.start();
    return node;
  }

  async startAll(): Promise<void> {
    for (const id of this.ids) await this.startNode(id);
  }

  /** `docker kill`: el proceso muere sin apagado ordenado; su almacenamiento sobrevive. */
  async kill(id: NodeId): Promise<void> {
    this.down.add(id);
    const node = this.nodes.get(id);
    this.nodes.delete(id);
    await node?.stop();
  }

  /** Corta los enlaces entre los grupos (en ambos sentidos). */
  partition(groupA: NodeId[], groupB: NodeId[]): void {
    for (const a of groupA) {
      for (const b of groupB) {
        this.cut.add(`${a}>${b}`);
        this.cut.add(`${b}>${a}`);
      }
    }
  }

  heal(): void {
    this.cut.clear();
  }

  node(id: NodeId): SeatLockNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`node ${id} is not running`);
    return n;
  }

  leaders(): SeatLockNode[] {
    return [...this.nodes.values()].filter((n) => n.role === 'LEADER');
  }

  /** Avanza el tiempo en pasos pequeños hasta que se cumpla el predicado (o vence el límite). */
  async runUntil(pred: () => boolean, maxMs: number, stepMs = 25): Promise<number> {
    const start = this.clock.monotonicMs();
    while (!pred()) {
      if (this.clock.monotonicMs() - start >= maxMs) throw new Error(`condition not met within ${maxMs} ms`);
      await this.clock.advance(stepMs);
    }
    return this.clock.monotonicMs() - start;
  }

  async run(ms: number, stepMs = 25): Promise<void> {
    for (let t = 0; t < ms; t += stepMs) await this.clock.advance(stepMs);
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.nodes.keys()]) await this.kill(id);
  }
}
