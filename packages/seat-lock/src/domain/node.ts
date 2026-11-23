import { Mutex, ProblemError, randomInt, type Clock, type Rng } from '@skylock/shared';

import type { LogStore, PeerTransport } from './ports.js';
import { SeatState, checkInvariants, type ApplyEffect, type InvariantReport, type Tx } from './state.js';
import {
  compareTokens,
  type Command,
  type CoordinatorMsg,
  type CoordinatorReply,
  type ElectionMsg,
  type ElectionReply,
  type LogEntry,
  type LogReadReply,
  type NodeId,
  type ReplicateMsg,
  type ReplicateReply,
  type Role,
  type SeatSeed,
  type TxState,
} from './types.js';

export interface NodeConfig {
  nodeId: NodeId;
  peers: NodeId[];
  quorum: number;
  heartbeatIntervalMs: number;
  heartbeatMisses: number;
  leaderLeaseMs: number;
  electionTimeoutMinMs: number;
  electionTimeoutMaxMs: number;
  bullyPreempt: boolean;
  /** Espera máxima de ACKs de quórum para confirmar una escritura. */
  replicationTimeoutMs: number;
  /** Timeout de cada RPC entre réplicas (heartbeat/AppendEntries/ELECTION). */
  rpcTimeoutMs: number;
  /** Presupuesto de bytes por AppendEntries (siempre al menos 1 entrada). Hallazgo F10 (R-20). */
  replicationMaxBytes?: number;
  queueMax: number;
  maxBatch: number;
  defaultLockTtlMs: number;
  reaperIntervalMs: number;
  invariantIntervalMs: number;
}

/** Observador de efectos (logs, métricas, SSE). Mantiene el dominio libre de infraestructura. */
export interface NodeObserver {
  bully(msg: { type: string; from: NodeId; to: NodeId | 'all'; term: number; detail?: string }): void;
  roleChanged(info: { role: Role; term: number; leaderId: NodeId | null; reason: string }): void;
  electionStarted(info: { term: number }): void;
  leaderElected(info: {
    leaderId: NodeId;
    term: number;
    electionMs: number;
    recoveredLsn: number;
    commitLsn: number;
  }): void;
  applied(effect: ApplyEffect, asLeader: boolean): void;
  invariantViolations(newViolations: string[]): void;
  queueDepth(depth: number): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

export const silentObserver: NodeObserver = {
  bully: () => undefined,
  roleChanged: () => undefined,
  electionStarted: () => undefined,
  leaderElected: () => undefined,
  applied: () => undefined,
  invariantViolations: () => undefined,
  queueDepth: () => undefined,
  warn: () => undefined,
};

export type WriteRequest =
  | { kind: 'lock'; txId: string; eventId: string; seatIds: string[]; ttlMs?: number }
  | { kind: 'renew'; txId: string; fencingToken: string; ttlMs?: number }
  | { kind: 'confirm'; txId: string; fencingToken: string }
  | { kind: 'release'; txId: string; fencingToken: string | null; reason: string }
  | { kind: 'compensate'; txId: string; fencingToken: string; reason: string }
  | { kind: 'expire'; txId: string }
  | { kind: 'create_event'; eventId: string; name: string; seats: SeatSeed[] };

export interface TxView {
  txId: string;
  eventId: string | null;
  state: TxState | 'UNKNOWN_TX';
  fencingToken: string | null;
  seatIds: string[];
  expiresAt: number | null;
}

export type WriteResult =
  | { kind: 'tx'; tx: TxView; leaderId: NodeId; term: number }
  | { kind: 'event'; eventId: string; seats: number }
  | { kind: 'skipped' };

/** Escritura recibida por un seguidor: hay que redirigir al líder (307). */
export class NotLeaderError extends Error {
  constructor(readonly leaderId: NodeId) {
    super(`not the leader; leader is ${leaderId}`);
    this.name = 'NotLeaderError';
  }
}

type Plan =
  | { type: 'reply'; result: WriteResult }
  | { type: 'append'; cmd: Command; result: () => WriteResult }
  | { type: 'wait'; lsn: number; result: () => WriteResult };

interface Pending {
  req: WriteRequest;
  resolve: (r: WriteResult) => void;
  reject: (e: unknown) => void;
}

interface PeerProgress {
  nextLsn: number;
  matchLsn: number;
  lastAckAt: number | null;
  inflight: boolean;
}

interface Waiter {
  resolve: () => void;
  reject: (e: unknown) => void;
}

const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Réplica de seat-lock (ADR-0003): **Bully** decide quién propone liderazgo, el **quórum
 * de mayoría** decide si puede escribir y la **intersección de quórums** garantiza que el
 * nuevo líder no pierde entradas confirmadas. La replicación usa AppendEntries (estilo Raft)
 * con `term` monotónico, de modo que un líder obsoleto nunca puede confirmar.
 */
const entryBytes = new WeakMap<LogEntry, number>();
/** Tamaño serializado de una entrada (memoizado: las entradas del log son inmutables). */
function sizeOf(e: LogEntry): number {
  let n = entryBytes.get(e);
  if (n === undefined) {
    n = JSON.stringify(e).length;
    entryBytes.set(e, n);
  }
  return n;
}

/**
 * Lote de AppendEntries acotado por número Y por bytes; siempre incluye al menos una entrada para
 * garantizar progreso. Hallazgo F10 (R-20): con solo el límite de 500 entradas, un seguidor atrasado
 * recibía varios MB en una RPC, respondía 413 (bodyLimit) y nunca se ponía al día; el líder perdía
 * el lease en cada término ⇒ livelock de elecciones (13+ términos seguidos sin escrituras).
 */
export function takeEntries(log: readonly LogEntry[], from: number, maxEntries: number, maxBytes: number): LogEntry[] {
  const out: LogEntry[] = [];
  let bytes = 0;
  for (let i = from; i < log.length && out.length < maxEntries; i++) {
    const e = log[i] as LogEntry;
    const n = sizeOf(e);
    if (out.length > 0 && bytes + n > maxBytes) break;
    out.push(e);
    bytes += n;
  }
  return out;
}

export class SeatLockNode {
  role: Role = 'FOLLOWER';
  term = 0;
  votedFor: NodeId | null = null;
  leaderId: NodeId | null = null;
  commitLsn = 0;

  private log: LogEntry[] = [];
  /** Estado aplicado hasta commitLsn (lo que ven las lecturas y las respuestas). */
  readonly committed = new SeatState();
  /** Solo en el líder: estado tras TODO su log (incluye no confirmadas) para validar nuevas escrituras. */
  private tip: SeatState | null = null;

  private readonly peers = new Map<NodeId, PeerProgress>();
  private readonly waiters = new Map<number, Waiter[]>();
  private queue: Pending[] = [];
  private draining = false;
  private readonly mutex = new Mutex();
  private electionInProgress = false;
  private lastElectionAt = -Infinity;
  private nextElectionBackoffMs = 0;
  private lastHeartbeatAt = 0;
  private lastHeartbeatSentAt = -Infinity;
  private lastReapAt = 0;
  private lastInvariantAt = 0;
  private expiring = new Set<string>();
  private reportedViolations = new Set<string>();
  private lastAudit: InvariantReport & { checkedAt: number } = { violations: [], events: [], checkedAt: 0 };
  private stopped = true;
  private abort = new AbortController();
  private loopDone: Promise<void> = Promise.resolve();
  private readonly tickMs: number;

  constructor(
    readonly cfg: NodeConfig,
    private readonly clock: Clock,
    private readonly rng: Rng,
    private readonly store: LogStore,
    private readonly transport: PeerTransport,
    private readonly obs: NodeObserver = silentObserver,
  ) {
    for (const p of cfg.peers) this.peers.set(p, { nextLsn: 1, matchLsn: 0, lastAckAt: null, inflight: false });
    this.tickMs = Math.max(10, Math.floor(cfg.heartbeatIntervalMs / 4));
  }

  // ── Ciclo de vida ──────────────────────────────────────────────────────────

  async start(): Promise<void> {
    const { meta, entries } = await this.store.load();
    this.term = meta.term;
    this.votedFor = meta.votedFor;
    this.log = entries;
    this.applyCommitted(Math.min(meta.commitLsn, this.lastLsn()), false);
    // Bully clásico: un proceso que (re)arranca convoca elección. Se programa tras una
    // espera aleatoria salvo que antes llegue un heartbeat de un líder vigente.
    this.lastHeartbeatAt = this.clock.monotonicMs() - this.suspicionMs() + this.electionTimeout();
    this.stopped = false;
    this.abort = new AbortController();
    this.loopDone = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort(new Error('node stopped'));
    if (this.role === 'LEADER') this.stepDown('FOLLOWER', 'shutdown');
    await this.loopDone;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.clock.sleep(this.tickMs, this.abort.signal);
      } catch {
        break; // stop() abortó la espera
      }
      if (this.stopped) break;
      try {
        await this.tick();
      } catch (err) {
        this.obs.warn('tick failed', { err: (err as Error).message });
      }
    }
  }

  private async tick(): Promise<void> {
    const now = this.clock.monotonicMs();
    if (this.role === 'LEADER') {
      if (now - this.lastHeartbeatSentAt >= this.cfg.heartbeatIntervalMs) {
        this.lastHeartbeatSentAt = now;
        this.replicateAll();
      }
      this.checkLease(now);
      if (now - this.lastReapAt >= this.cfg.reaperIntervalMs) {
        this.lastReapAt = now;
        this.reap();
      }
    } else if (!this.electionInProgress) {
      const leaderSilent = now - this.lastHeartbeatAt > this.suspicionMs();
      const retryDue = now - this.lastElectionAt >= this.nextElectionBackoffMs;
      if (leaderSilent && retryDue) void this.startElection('leader silent');
    }
    if (now - this.lastInvariantAt >= this.cfg.invariantIntervalMs) {
      this.lastInvariantAt = now;
      this.audit();
    }
  }

  // ── Consultas ──────────────────────────────────────────────────────────────

  lastLsn(): number {
    return this.log.length;
  }

  lastTerm(): number {
    return this.log[this.log.length - 1]?.term ?? 0;
  }

  private termAt(lsn: number): number {
    return lsn === 0 ? 0 : (this.log[lsn - 1]?.term ?? -1);
  }

  private suspicionMs(): number {
    return this.cfg.heartbeatIntervalMs * this.cfg.heartbeatMisses;
  }

  private electionTimeout(): number {
    return randomInt(this.rng, this.cfg.electionTimeoutMinMs, this.cfg.electionTimeoutMaxMs);
  }

  msSinceHeartbeat(): number | null {
    if (this.role === 'LEADER') {
      const acks = [...this.peers.values()].map((p) => p.lastAckAt).filter((x): x is number => x !== null);
      return acks.length ? Math.round(this.clock.monotonicMs() - Math.max(...acks)) : null;
    }
    return Math.round(this.clock.monotonicMs() - this.lastHeartbeatAt);
  }

  peerSnapshot(): { nodeId: NodeId; reachable: boolean; lastAckMs: number | null; matchLsn: number | null }[] {
    const now = this.clock.monotonicMs();
    return [...this.peers].map(([nodeId, p]) => ({
      nodeId,
      reachable: p.lastAckAt !== null && now - p.lastAckAt <= this.cfg.leaderLeaseMs * 2,
      lastAckMs: p.lastAckAt === null ? null : Math.round(now - p.lastAckAt),
      matchLsn: this.role === 'LEADER' ? p.matchLsn : null,
    }));
  }

  txView(txId: string, state: SeatState = this.committed): TxView {
    const tx = state.txs.get(txId);
    if (!tx) return { txId, eventId: null, state: 'UNKNOWN_TX', fencingToken: null, seatIds: [], expiresAt: null };
    return {
      txId,
      eventId: tx.eventId,
      state: tx.state,
      fencingToken: tx.fencingToken,
      seatIds: [...tx.seatIds],
      expiresAt: tx.state === 'LOCKED' ? tx.expiresAt : null,
    };
  }

  invariants(): InvariantReport & { checkedAt: number } {
    return this.lastAudit;
  }

  readLogFrom(fromLsn: number, limit = 1000): LogReadReply {
    const from = Math.max(1, fromLsn);
    return { entries: this.log.slice(from - 1, from - 1 + limit), lastLsn: this.lastLsn(), lastTerm: this.lastTerm() };
  }

  // ── Bully + quórum ─────────────────────────────────────────────────────────

  async startElection(reason: string): Promise<void> {
    if (this.electionInProgress || this.stopped || this.role === 'LEADER') return;
    this.electionInProgress = true;
    this.lastElectionAt = this.clock.monotonicMs();
    const t0 = this.lastElectionAt;
    if (this.role !== 'READ_ONLY') this.setRole('CANDIDATE', null, `election: ${reason}`);
    this.obs.electionStarted({ term: this.term });
    try {
      const timeout = this.electionTimeout();
      const higher = this.cfg.peers.filter((p) => p > this.cfg.nodeId);
      const answers = await Promise.allSettled(
        higher.map(async (p) => {
          this.obs.bully({ type: 'ELECTION', from: this.cfg.nodeId, to: p, term: this.term });
          const r = await this.transport.election(p, { candidateId: this.cfg.nodeId, term: this.term }, timeout);
          this.obs.bully({ type: 'OK', from: p, to: this.cfg.nodeId, term: r.term });
          return r;
        }),
      );
      if (answers.some((a) => a.status === 'fulfilled')) {
        // Un nodo mayor está vivo: él se encarga. Esperamos su COORDINATOR.
        const established = await this.waitUntil(() => this.role === 'FOLLOWER' && this.leaderId !== null, timeout * 2);
        if (!established) this.scheduleRetry();
        return;
      }
      await this.proposeLeadership(t0);
    } finally {
      this.electionInProgress = false;
    }
  }

  private scheduleRetry(): void {
    this.nextElectionBackoffMs = this.electionTimeout();
  }

  private async proposeLeadership(t0: number): Promise<void> {
    const proposed = Math.max(this.term, this.lastTerm()) + 1;
    await this.persistVote(proposed, this.cfg.nodeId);
    const timeout = this.electionTimeout();
    const results = await Promise.allSettled(
      this.cfg.peers.map(async (p) => {
        this.obs.bully({ type: 'COORDINATOR', from: this.cfg.nodeId, to: p, term: proposed });
        const r = await this.transport.coordinator(p, { leaderId: this.cfg.nodeId, term: proposed }, timeout);
        this.obs.bully({
          type: r.ack ? 'ACK' : 'NACK',
          from: p,
          to: this.cfg.nodeId,
          term: r.term,
          ...(r.reason ? { detail: r.reason } : {}),
        });
        return { peer: p, reply: r };
      }),
    );
    if (this.term !== proposed || this.role === 'FOLLOWER') return; // otro líder ganó mientras tanto
    const replies = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const higherTerm = Math.max(0, ...replies.map((r) => r.reply.term));
    if (higherTerm > proposed) {
      await this.adoptTerm(higherTerm, null);
      this.setRole('FOLLOWER', null, 'coordinator rejected: higher term');
      this.scheduleRetry();
      return;
    }
    const acks = replies.filter((r) => r.reply.ack);
    if (acks.length + 1 < this.cfg.quorum) {
      // RF-SEAT-03: sin mayoría no hay liderazgo → minoría en solo lectura (sin split-brain).
      this.setRole('READ_ONLY', null, `no quorum (${acks.length + 1}/${this.cfg.quorum})`);
      this.scheduleRetry();
      return;
    }

    // RF-SEAT-07: adoptar el log más completo del quórum antes de aceptar escrituras.
    const best = acks.reduce<{ peer: NodeId | null; lastTerm: number; lastLsn: number }>(
      (acc, a) =>
        a.reply.lastTerm > acc.lastTerm || (a.reply.lastTerm === acc.lastTerm && a.reply.lastLsn > acc.lastLsn)
          ? { peer: a.peer, lastTerm: a.reply.lastTerm, lastLsn: a.reply.lastLsn }
          : acc,
      { peer: null, lastTerm: this.lastTerm(), lastLsn: this.lastLsn() },
    );
    if (best.peer !== null) {
      try {
        await this.catchUpFrom(best.peer);
      } catch (err) {
        this.obs.warn('catch-up failed; aborting leadership', { peer: best.peer, err: (err as Error).message });
        this.setRole('READ_ONLY', null, 'catch-up failed');
        this.scheduleRetry();
        return;
      }
    }
    if (this.term !== proposed) return;

    const now = this.clock.monotonicMs();
    for (const [p, prog] of this.peers) {
      prog.nextLsn = this.lastLsn() + 1;
      prog.matchLsn = 0;
      prog.inflight = false;
      prog.lastAckAt = acks.some((a) => a.peer === p) ? now : null;
    }
    this.tip = this.committed.clone();
    for (let lsn = this.committed.appliedLsn + 1; lsn <= this.lastLsn(); lsn++) this.tip.apply(this.entryAt(lsn));
    this.setRole('LEADER', this.cfg.nodeId, 'won election');
    this.nextElectionBackoffMs = 0;
    // Entrada NOOP del nuevo term: al confirmarse, confirma también todo lo heredado (regla de Raft).
    const noop = await this.appendLocal([{ op: 'NOOP' }]);
    this.lastHeartbeatSentAt = now;
    this.replicateAll();
    this.obs.leaderElected({
      leaderId: this.cfg.nodeId,
      term: this.term,
      electionMs: Math.round(this.clock.monotonicMs() - t0),
      recoveredLsn: this.lastLsn(),
      commitLsn: this.commitLsn,
    });
    if (this.cfg.quorum === 1) this.advanceCommit();
    void this.waitCommit(noop[0] ?? 0).catch(() => undefined);
  }

  private async catchUpFrom(peer: NodeId): Promise<void> {
    // Lo confirmado (≤ commitLsn) es idéntico en todas las réplicas; lo posterior se sustituye
    // por el log del peer más completo del quórum.
    const fetched: LogEntry[] = [];
    let from = this.commitLsn + 1;
    for (;;) {
      const reply = await this.transport.readLog(peer, from, this.cfg.rpcTimeoutMs * 2);
      fetched.push(...reply.entries);
      if (reply.entries.length === 0 || from + reply.entries.length > reply.lastLsn) break;
      from += reply.entries.length;
    }
    fetched.forEach((e, i) => {
      if (e.lsn !== this.commitLsn + 1 + i) throw new Error(`catch-up gap at lsn ${e.lsn}`);
    });
    await this.mutex.run(async () => {
      if (this.lastLsn() > this.commitLsn) {
        await this.store.truncateFrom(this.commitLsn + 1);
        this.log.length = this.commitLsn;
      }
      if (fetched.length > 0) {
        await this.store.append(fetched);
        this.log.push(...fetched);
      }
    });
  }

  /** Mensaje ELECTION de un nodo de ID menor: respondemos OK y, si no somos líder, convocamos la nuestra. */
  onElection(msg: ElectionMsg): ElectionReply {
    this.obs.bully({ type: 'ELECTION<-', from: msg.candidateId, to: this.cfg.nodeId, term: msg.term });
    if (msg.candidateId < this.cfg.nodeId) {
      if (this.role === 'LEADER') {
        this.lastHeartbeatSentAt = this.clock.monotonicMs();
        this.replicateAll(); // reafirma el liderazgo de inmediato
      } else {
        void this.startElection(`ELECTION from ${msg.candidateId}`);
      }
    }
    return { answer: 'OK', fromId: this.cfg.nodeId, term: this.term };
  }

  async onCoordinator(msg: CoordinatorMsg): Promise<CoordinatorReply> {
    const base = { fromId: this.cfg.nodeId, lastTerm: this.lastTerm(), lastLsn: this.lastLsn() };
    if (msg.term < this.term || (msg.term === this.term && this.votedFor !== null && this.votedFor !== msg.leaderId)) {
      return { ...base, ack: false, reason: 'STALE_TERM', term: this.term };
    }
    if (this.cfg.bullyPreempt && msg.leaderId < this.cfg.nodeId) {
      // Bully: un proceso de ID mayor vivo nunca acepta a uno menor; toma el control.
      void this.startElection(`COORDINATOR from lower id ${msg.leaderId}`);
      return { ...base, ack: false, reason: 'HIGHER_ID_ALIVE', term: this.term };
    }
    await this.adoptTerm(msg.term, msg.leaderId);
    this.setRole('FOLLOWER', msg.leaderId, `accepted COORDINATOR ${msg.leaderId}`);
    this.lastHeartbeatAt = this.clock.monotonicMs();
    return { ...base, ack: true, term: this.term };
  }

  private async adoptTerm(term: number, votedFor: NodeId | null): Promise<void> {
    if (term > this.term || (term === this.term && votedFor !== null && this.votedFor === null)) {
      await this.persistVote(term, votedFor);
    }
  }

  private async persistVote(term: number, votedFor: NodeId | null): Promise<void> {
    // El voto se persiste ANTES de responder: tras un reinicio no se vota dos veces en el mismo term.
    await this.store.saveVote(term, votedFor);
    this.term = term;
    this.votedFor = votedFor;
  }

  // ── Replicación ────────────────────────────────────────────────────────────

  async onReplicate(msg: ReplicateMsg): Promise<ReplicateReply> {
    return this.mutex.run(async () => {
      if (msg.term < this.term) return { ack: false, reason: 'STALE_TERM', term: this.term, lastLsn: this.lastLsn() };
      if (msg.term > this.term) await this.persistVote(msg.term, msg.leaderId);
      if (this.role !== 'FOLLOWER' || this.leaderId !== msg.leaderId) {
        this.setRole('FOLLOWER', msg.leaderId, `AppendEntries from leader ${msg.leaderId} term ${msg.term}`);
      }
      this.lastHeartbeatAt = this.clock.monotonicMs();
      if (this.cfg.bullyPreempt && msg.leaderId < this.cfg.nodeId && !this.electionInProgress) {
        const now = this.clock.monotonicMs();
        if (now - this.lastElectionAt >= Math.max(this.nextElectionBackoffMs, this.cfg.electionTimeoutMaxMs)) {
          void this.startElection(`leader ${msg.leaderId} has lower id`);
        }
      }

      if (msg.prevLsn > this.lastLsn()) {
        return { ack: false, reason: 'LOG_MISMATCH', term: this.term, lastLsn: this.lastLsn() };
      }
      if (msg.prevLsn > 0 && this.termAt(msg.prevLsn) !== msg.prevTerm) {
        const cut = Math.max(this.commitLsn + 1, msg.prevLsn);
        await this.truncateFrom(cut);
        return { ack: false, reason: 'LOG_MISMATCH', term: this.term, lastLsn: cut - 1 };
      }
      const toAppend: LogEntry[] = [];
      for (const e of msg.entries) {
        const existing = this.log[e.lsn - 1];
        if (existing && existing.term === e.term) continue;
        if (existing) await this.truncateFrom(e.lsn);
        if (e.lsn === this.lastLsn() + 1 + toAppend.length) toAppend.push(e);
      }
      if (toAppend.length > 0) {
        await this.store.append(toAppend);
        this.log.push(...toAppend);
      }
      const newCommit = Math.min(msg.commitLsn, this.lastLsn());
      if (newCommit > this.commitLsn) {
        this.applyCommitted(newCommit, false);
        void this.store
          .saveCommitLsn(newCommit)
          .catch((err: unknown) => this.obs.warn('commit persist failed', { err }));
      }
      return { ack: true, term: this.term, lastLsn: this.lastLsn() };
    });
  }

  private async truncateFrom(lsn: number): Promise<void> {
    if (lsn <= this.commitLsn) throw new Error(`refusing to truncate committed lsn ${lsn} (commit ${this.commitLsn})`);
    if (lsn > this.lastLsn()) return;
    await this.store.truncateFrom(lsn);
    this.log.length = lsn - 1;
  }

  private replicateAll(): void {
    for (const p of this.cfg.peers) void this.replicateTo(p);
  }

  private async replicateTo(peer: NodeId): Promise<void> {
    const prog = this.peers.get(peer);
    if (!prog || prog.inflight || this.role !== 'LEADER') return;
    prog.inflight = true;
    const term = this.term;
    try {
      for (let round = 0; round < 50 && this.role === 'LEADER' && this.term === term; round++) {
        const prevLsn = Math.min(prog.nextLsn - 1, this.lastLsn());
        const entries = takeEntries(this.log, prevLsn, 500, this.cfg.replicationMaxBytes ?? 192 * 1024);
        const reply = await this.transport.replicate(
          peer,
          {
            leaderId: this.cfg.nodeId,
            term,
            prevLsn,
            prevTerm: this.termAt(prevLsn),
            entries,
            commitLsn: this.commitLsn,
          },
          this.cfg.rpcTimeoutMs,
        );
        if (reply.term > this.term) {
          await this.adoptTerm(reply.term, null);
          this.stepDown('FOLLOWER', `peer ${peer} has higher term ${reply.term}`);
          return;
        }
        if (this.role !== 'LEADER' || this.term !== term) return;
        prog.lastAckAt = this.clock.monotonicMs();
        if (reply.ack) {
          prog.matchLsn = Math.max(prog.matchLsn, prevLsn + entries.length);
          prog.nextLsn = prog.matchLsn + 1;
          this.advanceCommit();
          if (prog.nextLsn > this.lastLsn()) return;
        } else {
          prog.nextLsn = Math.max(1, Math.min(prog.nextLsn - 1, reply.lastLsn + 1));
        }
      }
    } catch (err) {
      this.obs.warn('replicate failed', { peer, err: (err as Error).message });
    } finally {
      prog.inflight = false;
    }
  }

  /** commitLsn = mayor LSN presente en una mayoría Y del term actual (seguridad de Raft §5.4.2). */
  private advanceCommit(): void {
    if (this.role !== 'LEADER') return;
    const matches = [this.lastLsn(), ...[...this.peers.values()].map((p) => p.matchLsn)].sort((a, b) => b - a);
    const candidate = matches[this.cfg.quorum - 1] ?? 0;
    if (candidate > this.commitLsn && this.termAt(candidate) === this.term) {
      this.applyCommitted(candidate, true);
      void this.store.saveCommitLsn(candidate).catch((err: unknown) => this.obs.warn('commit persist failed', { err }));
    }
  }

  private entryAt(lsn: number): LogEntry {
    const e = this.log[lsn - 1];
    if (!e) throw new Error(`missing log entry ${lsn}`);
    return e;
  }

  private applyCommitted(upTo: number, asLeader: boolean): void {
    for (let lsn = this.committed.appliedLsn + 1; lsn <= upTo; lsn++) {
      const effect = this.committed.apply(this.entryAt(lsn));
      if (effect.kind === 'anomaly') this.obs.warn('apply anomaly', { lsn, detail: effect.detail });
      this.obs.applied(effect, asLeader);
    }
    this.commitLsn = Math.max(this.commitLsn, upTo);
    for (const [lsn, ws] of this.waiters) {
      if (lsn <= this.commitLsn) {
        this.waiters.delete(lsn);
        for (const w of ws) w.resolve();
      }
    }
  }

  private waitCommit(lsn: number): Promise<void> {
    if (lsn <= this.commitLsn) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const list = this.waiters.get(lsn) ?? [];
      list.push({ resolve, reject });
      this.waiters.set(lsn, list);
    });
  }

  private checkLease(now: number): void {
    const fresh = [...this.peers.values()].filter(
      (p) => p.lastAckAt !== null && now - p.lastAckAt <= this.cfg.leaderLeaseMs,
    ).length;
    if (fresh + 1 < this.cfg.quorum) {
      // El líder se degrada ANTES de que la mayoría pueda sospechar de él (lease < ventana de sospecha).
      this.stepDown(
        'READ_ONLY',
        `lease lost: ${fresh + 1}/${this.cfg.quorum} replicas acked within ${this.cfg.leaderLeaseMs} ms`,
      );
      this.lastElectionAt = now;
      this.scheduleRetry();
    }
  }

  private stepDown(role: Exclude<Role, 'LEADER'>, reason: string): void {
    this.setRole(role, null, reason);
  }

  /** Toda salida del rol LEADER pasa por aquí: las escrituras en vuelo fallan con "resultado incierto". */
  private leaveLeadership(reason: string): void {
    this.tip = null;
    this.expiring.clear();
    this.lastHeartbeatAt = this.clock.monotonicMs();
    const err = new ProblemError({
      status: 503,
      code: 'NOT_ENOUGH_REPLICAS',
      detail: `Leader stepped down before commit (${reason}); outcome unknown, retry with the same txId`,
      retryable: true,
      retryAfterMs: 500,
    });
    for (const ws of this.waiters.values()) for (const w of ws) w.reject(err);
    this.waiters.clear();
    for (const p of this.queue) p.reject(err);
    this.queue = [];
    this.obs.queueDepth(0);
  }

  private setRole(role: Role, leaderId: NodeId | null, reason: string): void {
    const changed = role !== this.role || leaderId !== this.leaderId;
    const wasLeader = this.role === 'LEADER';
    this.role = role;
    this.leaderId = leaderId;
    if (wasLeader && role !== 'LEADER') this.leaveLeadership(reason);
    if (changed) this.obs.roleChanged({ role, term: this.term, leaderId, reason });
  }

  private async waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = this.clock.monotonicMs() + timeoutMs;
    while (!pred()) {
      if (this.stopped || this.clock.monotonicMs() >= deadline) return pred();
      try {
        await this.clock.sleep(this.tickMs, this.abort.signal);
      } catch {
        return pred();
      }
    }
    return true;
  }

  // ── Escrituras (solo líder) ────────────────────────────────────────────────

  submit(req: WriteRequest): Promise<WriteResult> {
    if (this.role !== 'LEADER') return Promise.reject(this.notWritable());
    if (this.queue.length >= this.cfg.queueMax) {
      return Promise.reject(
        new ProblemError({
          status: 429,
          code: 'BACKPRESSURE',
          detail: `Lock queue full (${this.queue.length}/${this.cfg.queueMax})`,
          retryAfterMs: 1000,
        }),
      );
    }
    return new Promise<WriteResult>((resolve, reject) => {
      this.queue.push({ req, resolve, reject });
      this.obs.queueDepth(this.queue.length);
      void this.drain();
    });
  }

  /** Operaciones que solo el líder puede responder con autoridad (p. ej. estado de un tx para el recovery). */
  requireLeader(): void {
    if (this.role !== 'LEADER') throw this.notWritable();
  }

  private notWritable(): Error {
    if (this.role === 'FOLLOWER' && this.leaderId !== null) return new NotLeaderError(this.leaderId);
    if (this.role === 'READ_ONLY') {
      return new ProblemError({
        status: 503,
        code: 'NOT_ENOUGH_REPLICAS',
        detail: 'Cluster has no majority reachable from this node: read-only',
        retryable: true,
        retryAfterMs: 1000,
      });
    }
    return new ProblemError({
      status: 503,
      code: 'NOT_LEADER',
      detail: 'Leader election in progress',
      retryable: true,
      retryAfterMs: 300,
    });
  }

  /**
   * Procesa la cola en lotes: valida cada comando contra el estado "tip" (incluye lo
   * pendiente), agrega las entradas al log en UNA escritura y replica el lote. Las
   * respuestas se entregan solo cuando la entrada está confirmada por mayoría (RF-SEAT-04).
   */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && this.role === 'LEADER') {
        const batch = this.queue.splice(0, this.cfg.maxBatch);
        this.obs.queueDepth(this.queue.length);
        // Planificación y append bajo el mutex: cada comando se aplica al estado tip EN CUANTO se
        // planifica, así el siguiente comando del mismo lote ve su efecto. (Regresión F5: planificar
        // todo el lote antes de aplicar dejaba a dos LOCK del mismo asiento verlo libre a la vez.)
        let planned: { item: Pending; plan: Plan; lsn: number }[];
        let appended: LogEntry[];
        try {
          ({ planned, appended } = await this.mutex.run(async () => {
            if (this.role !== 'LEADER' || !this.tip) throw this.notWritable();
            const out: { item: Pending; plan: Plan; lsn: number }[] = [];
            const entries: LogEntry[] = [];
            for (const item of batch) {
              let plan: Plan;
              try {
                plan = this.plan(item.req);
              } catch (err) {
                item.reject(err);
                continue;
              }
              if (plan.type === 'append') {
                const entry: LogEntry = { lsn: this.lastLsn() + 1 + entries.length, term: this.term, cmd: plan.cmd };
                this.tip.apply(entry);
                entries.push(entry);
                out.push({ item, plan, lsn: entry.lsn });
              } else {
                out.push({ item, plan, lsn: plan.type === 'wait' ? plan.lsn : 0 });
              }
            }
            if (entries.length > 0) {
              try {
                await this.store.append(entries);
              } catch (err) {
                this.rebuildTip(); // el tip ya incluía entradas que no llegaron al log
                throw err;
              }
              this.log.push(...entries);
            }
            return { planned: out, appended: entries };
          }));
        } catch (err) {
          for (const item of batch) item.reject(err);
          continue;
        }
        for (const { item, plan, lsn } of planned) {
          if (plan.type === 'reply') {
            item.resolve(plan.result);
            continue;
          }
          // Término de la entrada que esta petición espera ver confirmada. Si al confirmarse la LSN
          // contiene una entrada de OTRO término, la nuestra fue sobrescrita por un líder nuevo
          // (regla de Raft): la petición falla en vez de responder con un estado que no la incluye.
          // Hallazgo de la regresión final (CH-07): el waiter se registraba tras perder el liderazgo,
          // leaveLeadership() ya no lo rechazaba y resolvía como seguidor ⇒ CONFIRM con 200 sin
          // aplicarse ⇒ booking COMMITTED con el asiento después EXPIRED.
          const expectedTerm = this.log[lsn - 1]?.term ?? this.term;
          this.awaitCommitted(lsn).then(() => {
            if (this.log[lsn - 1]?.term !== expectedTerm) {
              item.reject(
                new ProblemError({
                  status: 503,
                  code: 'NOT_ENOUGH_REPLICAS',
                  detail: `Entry ${lsn} was overwritten by a newer leader; not applied, retry with the same txId`,
                  retryable: true,
                  retryAfterMs: 500,
                }),
              );
              return;
            }
            const result = plan.result();
            // Defensa en profundidad: un CONFIRM confirmado tiene que dejar el asiento SOLD.
            if (item.req.kind === 'confirm' && result.kind === 'tx' && result.tx.state !== 'SOLD') {
              this.obs.invariantViolations([`committed CONFIRM for ${result.tx.txId} left state ${result.tx.state}`]);
              item.reject(
                new ProblemError({
                  status: 503,
                  code: 'NOT_ENOUGH_REPLICAS',
                  detail: `CONFIRM for ${result.tx.txId} not reflected (state ${result.tx.state}); retry with the same txId`,
                  retryable: true,
                  retryAfterMs: 500,
                }),
              );
              return;
            }
            // Defensa en profundidad: una escritura confirmada que no produjo su efecto es un bug,
            // nunca un éxito para el cliente (antes de la corrección F5 esto devolvía 201 con token nulo).
            if (plan.type === 'append' && result.kind === 'tx' && result.tx.state === 'UNKNOWN_TX') {
              this.obs.invariantViolations([`committed ${plan.cmd.op} for ${result.tx.txId} had no effect`]);
              item.reject(
                new ProblemError({ status: 500, code: 'INTERNAL', detail: `apply anomaly for ${result.tx.txId}` }),
              );
              return;
            }
            item.resolve(result);
          }, item.reject);
        }
        const appendCmds = appended;
        if (appendCmds.length > 0) {
          this.replicateAll();
          if (this.cfg.quorum === 1) this.advanceCommit();
        }
      }
      if (this.role !== 'LEADER') {
        const err = this.notWritable();
        for (const p of this.queue) p.reject(err);
        this.queue = [];
      }
    } finally {
      this.draining = false;
    }
  }

  /** Reconstruye el estado tip = confirmado + entradas no confirmadas del log. */
  private rebuildTip(): void {
    const tip = this.committed.clone();
    for (let lsn = tip.appliedLsn + 1; lsn <= this.lastLsn(); lsn++) tip.apply(this.entryAt(lsn));
    this.tip = tip;
  }

  private async appendLocal(cmds: Command[]): Promise<number[]> {
    return this.mutex.run(async () => {
      if (this.role !== 'LEADER') throw this.notWritable();
      const entries = cmds.map((cmd, i) => ({ lsn: this.lastLsn() + 1 + i, term: this.term, cmd }));
      await this.store.append(entries);
      this.log.push(...entries);
      for (const e of entries) this.tip?.apply(e);
      return entries.map((e) => e.lsn);
    });
  }

  private awaitCommitted(lsn: number): Promise<void> {
    const commit = this.waitCommit(lsn);
    const timeout = this.clock.sleep(this.cfg.replicationTimeoutMs).then(() => {
      throw new ProblemError({
        status: 503,
        code: 'NOT_ENOUGH_REPLICAS',
        detail: `No majority ACK within ${this.cfg.replicationTimeoutMs} ms; outcome unknown, retry with the same txId`,
        retryable: true,
        retryAfterMs: 500,
      });
    });
    return Promise.race([commit, timeout]);
  }

  /** Validación de un comando contra el estado tip del líder (que incluye lo pendiente de confirmar). */
  private plan(req: WriteRequest): Plan {
    const tip = this.tip;
    if (!tip) throw this.notWritable();
    const txResult = (txId: string) => (): WriteResult => ({
      kind: 'tx',
      tx: this.txView(txId),
      leaderId: this.cfg.nodeId,
      term: this.term,
    });

    switch (req.kind) {
      case 'create_event': {
        const existing = tip.events.get(req.eventId);
        if (existing) {
          if (existing.seatIds.length === req.seats.length) {
            return { type: 'reply', result: { kind: 'event', eventId: req.eventId, seats: existing.seatIds.length } };
          }
          throw new ProblemError({
            status: 409,
            code: 'IDEMPOTENCY_KEY_REUSE',
            detail: `Event ${req.eventId} exists with a different layout`,
          });
        }
        const clash = req.seats.find((s) => tip.seats.has(s.seatId));
        if (clash)
          throw new ProblemError({
            status: 409,
            code: 'VALIDATION_ERROR',
            detail: `Seat id ${clash.seatId} already exists`,
          });
        return {
          type: 'append',
          cmd: { op: 'CREATE_EVENT', eventId: req.eventId, name: req.name, seats: req.seats },
          result: () => ({ kind: 'event', eventId: req.eventId, seats: req.seats.length }),
        };
      }
      case 'lock': {
        const event = tip.events.get(req.eventId);
        if (!event)
          throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `Event ${req.eventId} not found` });
        const foreign = req.seatIds.filter((id) => tip.seats.get(id)?.eventId !== req.eventId);
        if (foreign.length > 0) {
          throw new ProblemError({
            status: 400,
            code: 'VALIDATION_ERROR',
            detail: `Seats not in event: ${foreign.join(', ')}`,
          });
        }
        const prior = tip.txs.get(req.txId);
        if (prior) {
          // RF-SEAT-06: el mismo txId jamás produce un segundo lock.
          if (!sameSet(prior.seatIds, req.seatIds)) {
            throw new ProblemError({
              status: 409,
              code: 'IDEMPOTENCY_KEY_REUSE',
              detail: `txId ${req.txId} already used for other seats`,
            });
          }
          if (prior.state === 'LOCKED' || prior.state === 'SOLD') {
            return { type: 'wait', lsn: prior.lockLsn, result: txResult(req.txId) };
          }
          throw new ProblemError({
            status: 409,
            code: 'IDEMPOTENCY_KEY_REUSE',
            detail: `txId ${req.txId} already finished (${prior.state})`,
          });
        }
        const taken = req.seatIds.filter((id) => tip.seats.get(id)?.status !== 'AVAILABLE');
        if (taken.length > 0) {
          const names = taken.map((id) => tip.seats.get(id)?.seatNumber ?? id).join(', ');
          throw new ProblemError({
            status: 409,
            code: 'SEAT_TAKEN',
            detail: `Seat ${names} is locked by another transaction`,
          });
        }
        return {
          type: 'append',
          cmd: {
            op: 'LOCK',
            txId: req.txId,
            eventId: req.eventId,
            seatIds: [...req.seatIds],
            expiresAt: this.clock.now() + (req.ttlMs ?? this.cfg.defaultLockTtlMs),
          },
          result: txResult(req.txId),
        };
      }
      case 'renew':
      case 'confirm':
      case 'compensate': {
        const tx = this.requireTx(tip, req.txId);
        this.checkToken(tx, req.fencingToken);
        if (req.kind === 'renew') {
          if (tx.state !== 'LOCKED') throw this.lockLost(tx);
          const cmd: Command = {
            op: 'RENEW',
            txId: tx.txId,
            expiresAt: this.clock.now() + (req.ttlMs ?? this.cfg.defaultLockTtlMs),
          };
          return { type: 'append', cmd, result: txResult(tx.txId) };
        }
        if (req.kind === 'confirm') {
          if (tx.state === 'SOLD') return { type: 'wait', lsn: tx.lastLsn, result: txResult(tx.txId) };
          if (tx.state !== 'LOCKED') throw this.lockLost(tx);
          return { type: 'append', cmd: { op: 'CONFIRM', txId: tx.txId }, result: txResult(tx.txId) };
        }
        if (tx.state === 'SOLD' || tx.state === 'LOCKED') {
          return {
            type: 'append',
            cmd: { op: 'COMPENSATE', txId: tx.txId, reason: req.reason },
            result: txResult(tx.txId),
          };
        }
        return { type: 'wait', lsn: tx.lastLsn, result: txResult(tx.txId) };
      }
      case 'release': {
        const tx = tip.txs.get(req.txId);
        if (!tx)
          return {
            type: 'reply',
            result: { kind: 'tx', tx: this.txView(req.txId, tip), leaderId: this.cfg.nodeId, term: this.term },
          };
        if (req.fencingToken !== null) this.checkToken(tx, req.fencingToken);
        if (tx.state === 'LOCKED') {
          return {
            type: 'append',
            cmd: { op: 'RELEASE', txId: tx.txId, reason: req.reason },
            result: txResult(tx.txId),
          };
        }
        if (tx.state === 'SOLD') {
          throw new ProblemError({
            status: 409,
            code: 'VALIDATION_ERROR',
            detail: `Seats of ${tx.txId} are SOLD; use compensate`,
          });
        }
        return { type: 'wait', lsn: tx.lastLsn, result: txResult(tx.txId) };
      }
      case 'expire': {
        const tx = tip.txs.get(req.txId);
        if (!tx || tx.state !== 'LOCKED' || tx.expiresAt > this.clock.now())
          return { type: 'reply', result: { kind: 'skipped' } };
        return { type: 'append', cmd: { op: 'EXPIRE', txId: tx.txId }, result: txResult(tx.txId) };
      }
    }
  }

  private requireTx(state: SeatState, txId: string): Tx {
    const tx = state.txs.get(txId);
    if (!tx) throw new ProblemError({ status: 404, code: 'UNKNOWN_TX', detail: `Transaction ${txId} has no lock` });
    return tx;
  }

  /** RF-SEAT-05: toda operación sobre un lock exige el token vigente; uno distinto es obsoleto. */
  private checkToken(tx: Tx, token: string): void {
    if (compareTokens(tx.fencingToken, token) !== 0) {
      throw new ProblemError({
        status: 409,
        code: 'STALE_FENCING_TOKEN',
        detail: `Fencing token ${token} does not match current token for ${tx.txId}`,
      });
    }
  }

  private lockLost(tx: Tx): ProblemError {
    return new ProblemError({ status: 409, code: 'STALE_FENCING_TOKEN', detail: `Lock of ${tx.txId} is ${tx.state}` });
  }

  /** RF-SEAT-05: solo el líder libera locks vencidos, escribiendo EXPIRE en el log replicado. */
  private reap(): void {
    if (!this.tip) return;
    const now = this.clock.now();
    for (const tx of this.tip.txs.values()) {
      if (tx.state !== 'LOCKED' || tx.expiresAt > now || this.expiring.has(tx.txId)) continue;
      this.expiring.add(tx.txId);
      this.submit({ kind: 'expire', txId: tx.txId })
        .catch((err: unknown) => this.obs.warn('expire failed', { txId: tx.txId, err: (err as Error).message }))
        .finally(() => this.expiring.delete(tx.txId));
    }
  }

  private audit(): void {
    const report = checkInvariants(this.committed);
    this.lastAudit = { ...report, checkedAt: this.clock.now() };
    const fresh = report.violations.filter((v) => !this.reportedViolations.has(v));
    for (const v of fresh) this.reportedViolations.add(v);
    if (fresh.length > 0) this.obs.invariantViolations(fresh);
  }
}
