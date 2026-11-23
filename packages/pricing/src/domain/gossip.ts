import type { Clock, Rng } from '@skylock/shared';
import type { Digest, GossipRecord, MergeResult, PricingState } from './records.js';

export interface PullMsg {
  fromNode: string;
  round: number;
  digest: Digest;
}

export interface PullReply {
  newer: GossipRecord[];
  want: string[];
  digest: Digest;
}

export interface PushMsg {
  fromNode: string;
  records: GossipRecord[];
}

export interface PushReply {
  applied: number;
  ignoredOlder: number;
  rejectedFuture: number;
  digestHash: string;
}

/** RPC entre réplicas (las URLs pasan por los proxies dirigidos de Toxiproxy). */
export interface GossipTransport {
  pull(peer: string, msg: PullMsg, timeoutMs: number): Promise<PullReply>;
  push(peer: string, msg: PushMsg, timeoutMs: number): Promise<PushReply>;
}

/** Persistencia del estado para arranque en frío tras kill -9 (snapshot + gossip). */
export interface SnapshotStore {
  load(): Promise<GossipRecord[]>;
  save(records: GossipRecord[]): Promise<void>;
}

export class MemorySnapshotStore implements SnapshotStore {
  saved: GossipRecord[] = [];
  async load(): Promise<GossipRecord[]> {
    return structuredClone(this.saved);
  }
  async save(records: GossipRecord[]): Promise<void> {
    this.saved = structuredClone(records);
  }
}

export interface GossipConfig {
  nodeId: string;
  peers: string[];
  intervalMs: number;
  fanout: number;
  jitter: number;
  rpcTimeoutMs: number;
  /** Sin una ronda exitosa en este tiempo la réplica sirve `stale: true`. */
  staleAfterMs: number;
  snapshotIntervalMs: number;
}

export interface GossipObserver {
  merged(result: MergeResult, from: string): void;
  convergedChanged(converged: boolean): void;
  round(info: { round: number; ok: number; failed: number; bytesOut: number; bytesIn: number }): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

export const silentGossipObserver: GossipObserver = {
  merged: () => undefined,
  convergedChanged: () => undefined,
  round: () => undefined,
  warn: () => undefined,
};

interface PeerInfo {
  lastContactAt: number | null;
  digestHash: string | null;
}

export interface GossipStatus {
  nodeId: string;
  round: number;
  lastRoundMs: number | null;
  converged: boolean;
  stale: boolean;
  ageMs: number | null;
  digestHash: string;
  records: number;
  peers: { nodeId: string; reachable: boolean; digestHash: string | null; lastContactMs: number | null }[];
}

const approxBytes = (x: unknown): number => JSON.stringify(x).length;

/**
 * Gossip push-pull de anti-entropía (RF-PRICE-01): cada ronda (intervalo ± jitter) se eligen
 * `fanout` peers al azar, se intercambia el digest completo y cada lado recibe lo que le falta.
 * Sin coordinador ni líder (RF-PRICE-07).
 */
export class GossipNode {
  private roundNo = 0;
  private lastRoundAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private readonly peerInfo = new Map<string, PeerInfo>();
  private wasConverged = false;
  private stopped = true;
  private abort = new AbortController();
  private loops: Promise<void>[] = [];

  constructor(
    readonly cfg: GossipConfig,
    readonly state: PricingState,
    private readonly clock: Clock,
    private readonly rng: Rng,
    private readonly transport: GossipTransport,
    private readonly snapshots: SnapshotStore,
    private readonly obs: GossipObserver = silentGossipObserver,
  ) {
    for (const p of cfg.peers) this.peerInfo.set(p, { lastContactAt: null, digestHash: null });
  }

  async start(): Promise<void> {
    // Arranque en frío: snapshot local primero; lo que falte (o sea más nuevo) llega por gossip.
    const snap = await this.snapshots.load();
    this.state.merge(snap);
    this.stopped = false;
    this.abort = new AbortController();
    this.loops = [this.gossipLoop(), this.snapshotLoop()];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort(new Error('stopped'));
    await Promise.all(this.loops);
    await this.snapshots.save(this.state.all());
  }

  private async sleep(ms: number): Promise<boolean> {
    try {
      await this.clock.sleep(ms, this.abort.signal);
      return true;
    } catch {
      return false; // stop() abortó la espera
    }
  }

  private async gossipLoop(): Promise<void> {
    while (!this.stopped) {
      const jitter = 1 + this.cfg.jitter * (2 * this.rng.next() - 1);
      if (!(await this.sleep(Math.round(this.cfg.intervalMs * jitter)))) return;
      await this.doRound();
    }
  }

  private async snapshotLoop(): Promise<void> {
    while (!this.stopped) {
      if (!(await this.sleep(this.cfg.snapshotIntervalMs))) return;
      try {
        await this.snapshots.save(this.state.all());
      } catch (err) {
        this.obs.warn('snapshot failed', { err: (err as Error).message });
      }
    }
  }

  /** Selección uniforme sin reemplazo de `fanout` peers (Fisher–Yates parcial con RNG inyectable). */
  pickPeers(): string[] {
    const pool = [...this.cfg.peers];
    const k = Math.min(this.cfg.fanout, pool.length);
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(this.rng.next() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j] as string, pool[i] as string];
    }
    return pool.slice(0, k);
  }

  async doRound(): Promise<void> {
    const round = ++this.roundNo;
    this.lastRoundAt = this.clock.monotonicMs();
    let ok = 0;
    let failed = 0;
    let bytesOut = 0;
    let bytesIn = 0;
    await Promise.all(
      this.pickPeers().map(async (peer) => {
        try {
          const msg: PullMsg = { fromNode: this.cfg.nodeId, round, digest: this.state.digest() };
          bytesOut += approxBytes(msg);
          const reply = await this.transport.pull(peer, msg, this.cfg.rpcTimeoutMs);
          bytesIn += approxBytes(reply);
          const merged = this.state.merge(reply.newer);
          if (merged.applied > 0 || merged.rejectedFuture > 0) this.obs.merged(merged, peer);
          let peerHash = reply.digest.hash;
          if (reply.want.length > 0) {
            const push: PushMsg = { fromNode: this.cfg.nodeId, records: this.state.get(reply.want) };
            bytesOut += approxBytes(push);
            const pr = await this.transport.push(peer, push, this.cfg.rpcTimeoutMs);
            peerHash = pr.digestHash;
          } else if (merged.applied > 0) {
            peerHash = reply.digest.hash; // el peer no cambió; yo sí
          }
          this.touchPeer(peer, peerHash);
          this.lastSuccessAt = this.clock.monotonicMs();
          ok++;
        } catch (err) {
          failed++;
          this.obs.warn('gossip exchange failed', { peer, err: (err as Error).message });
        }
      }),
    );
    this.obs.round({ round, ok, failed, bytesOut, bytesIn });
    this.updateConverged();
  }

  // ── Lado receptor ──────────────────────────────────────────────────────────

  onPull(msg: PullMsg): PullReply {
    const { newer, want } = this.state.diff(msg.digest.entries);
    const digest = this.state.digest();
    // Tras esta respuesta el iniciador tendrá lo mío; su hash final lo conoceremos en el push.
    this.touchPeer(msg.fromNode, want.length === 0 && newer.length === 0 ? msg.digest.hash : null);
    this.lastSuccessAt = this.clock.monotonicMs();
    return { newer, want, digest };
  }

  onPush(msg: PushMsg): PushReply {
    const r = this.state.merge(msg.records);
    if (r.applied > 0 || r.rejectedFuture > 0) this.obs.merged(r, msg.fromNode);
    const digestHash = this.state.digest().hash;
    this.touchPeer(msg.fromNode, digestHash);
    this.lastSuccessAt = this.clock.monotonicMs();
    this.updateConverged();
    return { applied: r.applied, ignoredOlder: r.ignoredOlder, rejectedFuture: r.rejectedFuture, digestHash };
  }

  private touchPeer(peer: string, hash: string | null): void {
    const info = this.peerInfo.get(peer);
    if (!info) return;
    info.lastContactAt = this.clock.monotonicMs();
    if (hash !== null) info.digestHash = hash;
  }

  // ── Estado ────────────────────────────────────────────────────────────────

  isStale(): boolean {
    return this.lastSuccessAt === null || this.clock.monotonicMs() - this.lastSuccessAt > this.cfg.staleAfterMs;
  }

  /**
   * `converged`: todos los peers contactados recientemente reportan el mismo hash de digest que yo
   * (los que llevan más de `staleAfterMs` sin contacto se consideran caídos y no cuentan).
   */
  isConverged(): boolean {
    const now = this.clock.monotonicMs();
    const mine = this.state.digest().hash;
    const live = [...this.peerInfo.values()].filter(
      (p) => p.lastContactAt !== null && now - p.lastContactAt <= this.cfg.staleAfterMs,
    );
    return live.length > 0 && live.every((p) => p.digestHash === mine);
  }

  private updateConverged(): void {
    const c = this.isConverged();
    if (c !== this.wasConverged) {
      this.wasConverged = c;
      this.obs.convergedChanged(c);
    }
  }

  status(): GossipStatus {
    const now = this.clock.monotonicMs();
    return {
      nodeId: this.cfg.nodeId,
      round: this.roundNo,
      lastRoundMs: this.lastRoundAt === null ? null : Math.round(now - this.lastRoundAt),
      converged: this.isConverged(),
      stale: this.isStale(),
      ageMs: this.lastSuccessAt === null ? null : Math.round(now - this.lastSuccessAt),
      digestHash: this.state.digest().hash,
      records: this.state.size(),
      peers: [...this.peerInfo].map(([nodeId, p]) => ({
        nodeId,
        reachable: p.lastContactAt !== null && now - p.lastContactAt <= this.cfg.staleAfterMs,
        digestHash: p.digestHash,
        lastContactMs: p.lastContactAt === null ? null : Math.round(now - p.lastContactAt),
      })),
    };
  }
}
