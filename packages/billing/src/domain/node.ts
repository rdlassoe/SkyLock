import { Mutex, ProblemError, type Clock } from '@skylock/shared';
import { v7 as uuidv7 } from 'uuid';
import {
  Ledger,
  receiptHash,
  type Authorization,
  type LedgerEffect,
  type Receipt,
  type Role,
  type WalEntry,
  type WalOp,
} from './ledger.js';

export interface NodeState {
  role: Role;
  epoch: number;
  commitLsn: number;
}

export interface BillingStore {
  /** `state === null` ⇒ primer arranque de este nodo. */
  load(): Promise<{ state: NodeState | null; entries: WalEntry[] }>;
  saveState(state: NodeState): Promise<void>;
  append(entries: WalEntry[]): Promise<void>;
  truncateFrom(lsn: number): Promise<void>;
  /** Entradas persistidas con `lsn >= from`, en orden (reconciliación tras una escritura ambigua). */
  readFrom(from: number): Promise<WalEntry[]>;
}

export interface ReplicateMsg {
  fromNode: number;
  epoch: number;
  prevLsn: number;
  prevEpoch: number;
  entries: WalEntry[];
  commitLsn: number;
}

export interface ReplicateReply {
  ack: boolean;
  reason?: 'STALE_EPOCH' | 'LOG_MISMATCH';
  epoch: number;
  lastLsn: number;
}

export interface PeerPort {
  replicate(msg: ReplicateMsg, timeoutMs: number): Promise<ReplicateReply>;
}

export class MemoryBillingStore implements BillingStore {
  state: NodeState | null = null;
  entries: WalEntry[] = [];
  /** Test: el próximo append se persiste pero la llamada falla (timeout tras el commit en la BD). */
  ambiguousNextAppend = false;
  async load() {
    return { state: this.state ? { ...this.state } : null, entries: structuredClone(this.entries) };
  }
  async saveState(s: NodeState) {
    this.state = { ...s };
  }
  async append(entries: WalEntry[]) {
    for (const e of entries) {
      if (e.lsn <= this.entries.length) throw new Error(`duplicate key: lsn ${e.lsn} already exists`);
      if (e.lsn !== this.entries.length + 1) throw new Error(`store gap at ${e.lsn}`);
      this.entries.push(structuredClone(e));
    }
    if (this.ambiguousNextAppend) {
      this.ambiguousNextAppend = false;
      throw new Error('Query read timeout');
    }
  }
  async truncateFrom(lsn: number) {
    this.entries = this.entries.filter((e) => e.lsn < lsn);
  }
  async readFrom(from: number) {
    return structuredClone(this.entries.filter((e) => e.lsn >= from));
  }
}

export interface BillingConfigLite {
  nodeId: number;
  initialRole: Role;
  syncReplication: boolean;
  replicationTimeoutMs: number;
  holdTtlMs: number;
  heartbeatIntervalMs: number;
  reaperIntervalMs: number;
  /** Máximo de escrituras por lote de group commit. */
  maxBatch: number;
}

export interface BillingObserver {
  roleChanged(info: { role: Role; epoch: number; reason: string }): void;
  applied(effect: LedgerEffect): void;
  doubleChargePrevented(reason: string): void;
  lostEntries(count: number): void;
  replicationLag(lag: number): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

export const silentBillingObserver: BillingObserver = {
  roleChanged: () => undefined,
  applied: () => undefined,
  doubleChargePrevented: () => undefined,
  lostEntries: () => undefined,
  replicationLag: () => undefined,
  warn: () => undefined,
};

export interface CaptureView {
  authId: string;
  transactionId: string;
  receiptId: string;
  receiptNo: string;
  amountCents: number;
}

type Plan<T> = { reply: T } | { op: WalOp; result: () => T };

interface PendingWrite {
  key: string;
  build: (l: Ledger) => Plan<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

const conflict = (
  code: 'NOT_PRIMARY' | 'STALE_EPOCH' | 'HOLD_EXPIRED' | 'IDEMPOTENCY_KEY_REUSE' | 'VALIDATION_ERROR',
  detail: string,
) => new ProblemError({ status: 409, code, detail, retryable: code === 'NOT_PRIMARY' });

/**
 * Nodo de billing activo-pasivo (ADR-0006). El WAL replicado es la fuente de verdad; el ledger
 * se deriva aplicándolo. Con SYNC_REPLICATION el primario solo confirma tras el ACK del pasivo
 * (RPO = 0) y esa misma réplica actúa de **fencing**: un primario zombi con epoch viejo recibe
 * STALE_EPOCH del nuevo primario y no puede cobrar (RF-BILL-03).
 */
export class BillingNode {
  role: Role = 'PASSIVE';
  epoch = 0;
  commitLsn = 0;
  readonly ledger = new Ledger();
  private log: WalEntry[] = [];
  private peerNext = 1;
  private peerAckLsn = 0;
  /**
   * Modo degradado decidido por el juez único (failover-controller): el peer está cercado
   * (caído o con epoch viejo), así que el primario confirma localmente hasta que el peer vuelva y
   * se ponga al día. El fencing se mantiene: un zombi necesita el ACK del nodo de epoch mayor.
   */
  solo = false;
  private readonly mutex = new Mutex();
  private stopped = true;
  private abort = new AbortController();
  private loops: Promise<void>[] = [];

  constructor(
    readonly cfg: BillingConfigLite,
    private readonly clock: Clock,
    private readonly store: BillingStore,
    private readonly peer: PeerPort,
    private readonly obs: BillingObserver = silentBillingObserver,
  ) {}

  // ── Ciclo de vida ──────────────────────────────────────────────────────────

  async start(): Promise<void> {
    const { state, entries } = await this.store.load();
    this.log = entries;
    if (state === null) {
      // Primer arranque: único momento en que se usa INITIAL_ROLE (epoch 1).
      this.role = this.cfg.initialRole;
      this.epoch = 1;
      await this.persistState();
    } else {
      // RF-BILL-08: tras cualquier reinicio el nodo vuelve como PASSIVE; solo una promoción
      // del failover-controller con un epoch mayor puede devolverlo a PRIMARY.
      this.role = 'PASSIVE';
      this.epoch = state.epoch;
      this.commitLsn = Math.min(state.commitLsn, this.lastLsn());
      await this.persistState();
    }
    this.applyUpTo(this.commitLsn);
    this.peerNext = this.lastLsn() + 1;
    this.obs.roleChanged({
      role: this.role,
      epoch: this.epoch,
      reason: state === null ? 'first boot' : 'restart ⇒ PASSIVE',
    });
    this.stopped = false;
    this.abort = new AbortController();
    this.loops = [this.heartbeatLoop(), this.reaperLoop()];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort(new Error('stopped'));
    await Promise.all(this.loops);
  }

  private async sleep(ms: number): Promise<boolean> {
    try {
      await this.clock.sleep(ms, this.abort.signal);
      return true;
    } catch {
      return false; // detenido
    }
  }

  /** El primario empuja periódicamente (también vacío): propaga commitLsn y detecta si quedó obsoleto. */
  private async heartbeatLoop(): Promise<void> {
    while (await this.sleep(this.cfg.heartbeatIntervalMs)) {
      if (this.role !== 'PRIMARY') continue;
      await this.mutex
        .run(async () => {
          if (this.role !== 'PRIMARY') return;
          const reply = await this.replicateToPeer();
          if (reply?.ack && !this.cfg.syncReplication) this.peerAckLsn = reply.lastLsn;
          // Entradas pendientes de un fallo previo: se confirman en cuanto el pasivo las tiene.
          if (reply?.ack && this.cfg.syncReplication && reply.lastLsn > this.commitLsn)
            this.commit(Math.min(reply.lastLsn, this.lastLsn()));
          this.maybeLeaveSolo(reply);
        })
        .catch((err: unknown) => this.obs.warn('heartbeat failed', { err: (err as Error).message }));
    }
  }

  private async reaperLoop(): Promise<void> {
    while (await this.sleep(this.cfg.reaperIntervalMs)) {
      if (this.role !== 'PRIMARY') continue;
      const now = this.clock.now();
      for (const a of this.ledger.auths.values()) {
        if (a.status !== 'HELD' || a.expiresAt > now) continue;
        // RF-BILL-05: un hold vencido se anula automáticamente (entrada replicada como cualquier otra).
        await this.write<null>(`auth:${a.authId}`, (l) => {
          const cur = l.auths.get(a.authId);
          return cur?.status === 'HELD'
            ? { op: { op: 'EXPIRE', authId: a.authId }, result: () => null }
            : { reply: null };
        }).catch((err: unknown) =>
          this.obs.warn('hold expiry failed', { authId: a.authId, err: (err as Error).message }),
        );
      }
    }
  }

  // ── Consultas ──────────────────────────────────────────────────────────────

  lastLsn(): number {
    return this.log.length;
  }

  private epochAt(lsn: number): number {
    return lsn === 0 ? 0 : (this.log[lsn - 1]?.epoch ?? -1);
  }

  replicationState() {
    return {
      nodeId: this.cfg.nodeId,
      role: this.role,
      epoch: this.epoch,
      lastLsn: this.lastLsn(),
      commitLsn: this.commitLsn,
      peerAckLsn: this.role === 'PRIMARY' ? this.peerAckLsn : null,
      lagLsn: this.role === 'PRIMARY' ? Math.max(0, this.lastLsn() - this.peerAckLsn) : 0,
      syncReplication: this.cfg.syncReplication,
      solo: this.solo,
      fingerprint: this.ledger.fingerprint(),
    };
  }

  readWal(from: number, limit = 1000): { entries: WalEntry[]; lastLsn: number; epoch: number } {
    return {
      entries: this.log.slice(Math.max(0, from - 1), Math.max(0, from - 1) + limit),
      lastLsn: this.lastLsn(),
      epoch: this.epoch,
    };
  }

  verifyReceipt(receiptId: string): { receipt: Receipt; valid: boolean; expectedHash: string } | null {
    const r = this.ledger.receipts.get(receiptId);
    if (!r) return null;
    const expectedHash = receiptHash(r.payload);
    return { receipt: r, valid: expectedHash === r.hash, expectedHash };
  }

  // ── Operaciones de negocio (solo PRIMARY) ─────────────────────────────────

  /** RF-BILL-04: idempotente por txId; mismo txId con otro importe ⇒ 409. */
  authorize(txId: string, amountCents: number): Promise<{ auth: Authorization; replay: boolean }> {
    return this.write<{ auth: Authorization; replay: boolean }>(`tx:${txId}`, (l) => {
      const existing = l.byTxId(txId);
      if (existing) {
        if (existing.amountCents !== amountCents) {
          this.obs.doubleChargePrevented('authorize with different amount');
          throw conflict('IDEMPOTENCY_KEY_REUSE', `txId ${txId} already authorized for ${existing.amountCents}`);
        }
        this.obs.doubleChargePrevented('duplicate authorize');
        return { reply: { auth: { ...existing }, replay: true } };
      }
      const authId = uuidv7();
      const now = this.clock.now();
      return {
        op: { op: 'AUTHORIZE', authId, txId, amountCents, createdAt: now, expiresAt: now + this.cfg.holdTtlMs },
        result: () => ({ auth: { ...(this.ledger.auths.get(authId) as Authorization) }, replay: false }),
      };
    });
  }

  /** Capturar dos veces ⇒ el mismo recibo, nunca dos transacciones. */
  capture(authId: string): Promise<{ capture: CaptureView; replay: boolean }> {
    const view = (a: Authorization): CaptureView => {
      const t = this.ledger.transactions.get(a.transactionId ?? '');
      return {
        authId: a.authId,
        transactionId: a.transactionId ?? '',
        receiptId: a.receiptId ?? '',
        receiptNo: t?.receiptNo ?? '',
        amountCents: a.amountCents,
      };
    };
    return this.write<{ capture: CaptureView; replay: boolean }>(`auth:${authId}`, (l) => {
      const a = this.requireAuth(l, authId);
      if (a.status === 'CAPTURED' || a.status === 'REFUNDED') {
        this.obs.doubleChargePrevented('duplicate capture');
        return { reply: { capture: view(a), replay: true } };
      }
      if (a.status !== 'HELD') throw conflict('HOLD_EXPIRED', `Authorization ${authId} is ${a.status}`);
      const op: WalOp = {
        op: 'CAPTURE',
        authId,
        transactionId: uuidv7(),
        receiptId: uuidv7(),
        issuedAt: this.clock.now(),
      };
      return { op, result: () => ({ capture: view(this.ledger.auths.get(authId) as Authorization), replay: false }) };
    });
  }

  void(authId: string, reason: string): Promise<Authorization> {
    return this.write<Authorization>(`auth:${authId}`, (l) => {
      const a = this.requireAuth(l, authId);
      if (a.status === 'VOIDED' || a.status === 'EXPIRED') return { reply: { ...a } };
      if (a.status !== 'HELD') throw conflict('VALIDATION_ERROR', `Authorization ${authId} is ${a.status}; use refund`);
      return {
        op: { op: 'VOID', authId, reason },
        result: () => ({ ...(this.ledger.auths.get(authId) as Authorization) }),
      };
    });
  }

  /** Compensación de saga: sobre CAPTURED reembolsa; sobre HELD anula; terminales ⇒ idempotente. */
  refund(authId: string, reason: string): Promise<Authorization> {
    return this.write<Authorization>(`auth:${authId}`, (l) => {
      const a = this.requireAuth(l, authId);
      if (a.status === 'CAPTURED')
        return {
          op: { op: 'REFUND', authId, reason },
          result: () => ({ ...(this.ledger.auths.get(authId) as Authorization) }),
        };
      if (a.status === 'HELD')
        return {
          op: { op: 'VOID', authId, reason },
          result: () => ({ ...(this.ledger.auths.get(authId) as Authorization) }),
        };
      return { reply: { ...a } };
    });
  }

  private requireAuth(l: Ledger, authId: string): Authorization {
    const a = l.auths.get(authId);
    if (!a) throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `Authorization ${authId} not found` });
    return a;
  }

  private requirePrimary(): void {
    if (this.role !== 'PRIMARY')
      throw conflict('NOT_PRIMARY', `Node ${this.cfg.nodeId} is PASSIVE (epoch ${this.epoch})`);
  }

  private queue: PendingWrite[] = [];
  private draining = false;

  /**
   * Toda escritura entra en una cola y se confirma por **lotes** (group commit): un append al WAL
   * y UNA réplica síncrona por lote. Hallazgo F5: con una réplica por escritura, 1000 reservas
   * concurrentes saturaban billing y los prepare vencían. Validación sin copia especulativa del
   * ledger: dos escrituras que tocan la misma clave (txId/authId) nunca van en el mismo lote.
   */
  private write<T>(key: string, build: (ledger: Ledger) => Plan<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ key, build, resolve: resolve as (v: unknown) => void, reject });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.cfg.maxBatch);
        const deferred = await this.mutex.run(() => this.processBatch(batch));
        this.queue.unshift(...deferred);
      }
    } finally {
      this.draining = false;
    }
  }

  private async processBatch(batch: PendingWrite[]): Promise<PendingWrite[]> {
    try {
      this.requirePrimary();
      await this.reconcileIfSuspect();
      // Entradas pendientes de un fallo previo: nunca se valida sobre un estado ambiguo.
      if (this.cfg.syncReplication && !this.solo && this.lastLsn() > this.commitLsn)
        await this.commitThrough(this.lastLsn());
    } catch (err) {
      for (const p of batch) p.reject(err);
      return [];
    }
    const touched = new Set<string>();
    const deferred: PendingWrite[] = [];
    const pending: { p: PendingWrite; result: () => unknown }[] = [];
    const entries: WalEntry[] = [];
    for (const p of batch) {
      if (touched.has(p.key)) {
        deferred.push(p);
        continue;
      }
      touched.add(p.key);
      let plan: Plan<unknown>;
      try {
        plan = p.build(this.ledger);
      } catch (err) {
        p.reject(err);
        continue;
      }
      if ('reply' in plan) {
        p.resolve(plan.reply);
        continue;
      }
      entries.push({ lsn: this.lastLsn() + 1 + entries.length, epoch: this.epoch, op: plan.op });
      pending.push({ p, result: plan.result });
    }
    if (entries.length === 0) return deferred;
    try {
      await this.appendWal(entries);
      await this.commitThrough(this.lastLsn());
    } catch (err) {
      for (const x of pending) x.p.reject(err);
      return deferred;
    }
    for (const x of pending) {
      try {
        x.p.resolve(x.result());
      } catch (err) {
        x.p.reject(err);
      }
    }
    return deferred;
  }

  private async commitThrough(lsn: number): Promise<void> {
    if (!this.cfg.syncReplication || this.solo) {
      // Async o degradado: confirma localmente; el pasivo se pone al día en el siguiente heartbeat (RPO > 0).
      this.commit(lsn);
      return;
    }
    const reply = await this.replicateToPeer();
    if (reply?.ack && reply.lastLsn >= lsn) {
      this.commit(lsn);
      return;
    }
    if (this.role !== 'PRIMARY')
      throw conflict('STALE_EPOCH', `Write rejected: a newer primary exists (local epoch ${this.epoch} is stale)`);
    throw new ProblemError({
      status: 503,
      code: 'REPLICATION_UNAVAILABLE',
      detail: 'Passive did not acknowledge the WAL entry; outcome unknown, retry with the same txId',
      retryable: true,
      retryAfterMs: 500,
    });
  }

  private maybeLeaveSolo(reply: ReplicateReply | null): void {
    if (this.solo && this.role === 'PRIMARY' && reply?.ack && reply.lastLsn >= this.lastLsn()) {
      this.solo = false;
      this.obs.roleChanged({
        role: 'PRIMARY',
        epoch: this.epoch,
        reason: 'peer caught up: back to synchronous replication',
      });
    }
  }

  private commit(lsn: number): void {
    if (lsn <= this.commitLsn) return;
    this.applyUpTo(lsn);
    void this.persistState().catch((err: unknown) =>
      this.obs.warn('persist commit failed', { err: (err as Error).message }),
    );
  }

  private applyUpTo(lsn: number): void {
    for (let i = this.ledger.appliedLsn + 1; i <= lsn; i++) {
      const e = this.log[i - 1];
      if (!e) break;
      const effect = this.ledger.apply(e);
      if (effect.kind === 'anomaly') this.obs.warn('ledger anomaly', { lsn: i, detail: effect.detail });
      this.obs.applied(effect);
    }
    this.commitLsn = Math.max(this.commitLsn, Math.min(lsn, this.ledger.appliedLsn));
  }

  /** AppendEntries hacia el pasivo, retrocediendo `peerNext` ante huecos. Devuelve null si el peer no responde. */
  private async replicateToPeer(): Promise<ReplicateReply | null> {
    for (let round = 0; round < 20; round++) {
      const prevLsn = Math.min(this.peerNext - 1, this.lastLsn());
      const entries = this.log.slice(prevLsn, prevLsn + 500);
      let reply: ReplicateReply;
      try {
        reply = await this.peer.replicate(
          {
            fromNode: this.cfg.nodeId,
            epoch: this.epoch,
            prevLsn,
            prevEpoch: this.epochAt(prevLsn),
            entries,
            commitLsn: this.commitLsn,
          },
          this.cfg.replicationTimeoutMs,
        );
      } catch (err) {
        this.obs.warn('replication failed', { err: (err as Error).message });
        return null;
      }
      if (reply.reason === 'STALE_EPOCH' || reply.epoch > this.epoch) {
        // Soy un primario zombi: existe otro con epoch mayor. Me degrado sin confirmar nada.
        this.obs.doubleChargePrevented('stale epoch: zombie primary fenced');
        await this.becomePassive(reply.epoch, `fenced by peer epoch ${reply.epoch}`);
        return reply;
      }
      if (reply.ack) {
        this.peerAckLsn = Math.max(this.peerAckLsn, prevLsn + entries.length);
        this.peerNext = this.peerAckLsn + 1;
        this.obs.replicationLag(this.lastLsn() - this.peerAckLsn);
        if (this.peerNext > this.lastLsn()) return reply;
      } else {
        this.peerNext = Math.max(1, Math.min(this.peerNext - 1, reply.lastLsn + 1));
      }
    }
    return null;
  }

  // ── Lado pasivo ────────────────────────────────────────────────────────────

  onReplicate(msg: ReplicateMsg): Promise<ReplicateReply> {
    return this.mutex.run(async () => {
      if (msg.epoch < this.epoch) {
        this.obs.doubleChargePrevented(`rejected replication from stale epoch ${msg.epoch}`);
        return { ack: false, reason: 'STALE_EPOCH', epoch: this.epoch, lastLsn: this.lastLsn() };
      }
      if (msg.epoch > this.epoch || this.role === 'PRIMARY') {
        await this.becomePassive(msg.epoch, `replication from primary ${msg.fromNode} epoch ${msg.epoch}`);
      }
      await this.reconcileIfSuspect();
      if (msg.prevLsn > this.lastLsn())
        return { ack: false, reason: 'LOG_MISMATCH', epoch: this.epoch, lastLsn: this.lastLsn() };
      if (msg.prevLsn > 0 && this.epochAt(msg.prevLsn) !== msg.prevEpoch) {
        await this.truncateFrom(msg.prevLsn);
        return { ack: false, reason: 'LOG_MISMATCH', epoch: this.epoch, lastLsn: this.lastLsn() };
      }
      const fresh: WalEntry[] = [];
      for (const e of msg.entries) {
        const mine = this.log[e.lsn - 1];
        if (mine && mine.epoch === e.epoch) continue;
        if (mine) await this.truncateFrom(e.lsn);
        if (e.lsn === this.lastLsn() + 1 + fresh.length) fresh.push(e);
      }
      if (fresh.length > 0) await this.appendWal(fresh);
      const newCommit = Math.min(msg.commitLsn, this.lastLsn());
      if (newCommit > this.commitLsn) this.commit(newCommit);
      return { ack: true, epoch: this.epoch, lastLsn: this.lastLsn() };
    });
  }

  /**
   * R-27: un INSERT del WAL puede quedar guardado en Postgres aunque la llamada falle (p. ej. "Query
   * read timeout" con la BD saturada). Si la memoria no se alinea con el disco, el nodo intenta luego
   * escribir LSN que ya existen ⇒ clave duplicada en CADA escritura ⇒ billing bloqueado (observado
   * tras un failover bajo sobrecarga). Tras un fallo se relee lo que realmente quedó persistido.
   */
  private tailSuspect = false;

  private async appendWal(entries: WalEntry[]): Promise<void> {
    try {
      await this.store.append(entries);
      this.log.push(...entries);
    } catch (err) {
      this.tailSuspect = true;
      await this.reconcileIfSuspect().catch(() => undefined); // si también falla, se reintenta luego
      throw err;
    }
  }

  private async reconcileIfSuspect(): Promise<void> {
    if (!this.tailSuspect) return;
    const tail = await this.store.readFrom(this.lastLsn() + 1);
    for (const e of tail) {
      if (e.lsn !== this.lastLsn() + 1) throw new Error(`replication_log gap at ${this.lastLsn() + 1}`);
      this.log.push(e);
    }
    this.tailSuspect = false;
    if (tail.length > 0)
      this.obs.warn('WAL reconciled with the store after an ambiguous append', {
        recovered: tail.length,
        lastLsn: this.lastLsn(),
      });
  }

  private async truncateFrom(lsn: number): Promise<void> {
    if (lsn > this.lastLsn()) return;
    const lost = this.lastLsn() - lsn + 1;
    if (lsn <= this.commitLsn) {
      // Solo posible en modo async: entradas confirmadas por un primario que nunca las replicó.
      this.obs.lostEntries(Math.min(lost, this.commitLsn - lsn + 1));
      this.rebuildLedger(lsn - 1);
    }
    await this.store.truncateFrom(lsn);
    this.log.length = lsn - 1;
  }

  private rebuildLedger(upTo: number): void {
    const fresh = new Ledger();
    for (let i = 1; i <= upTo; i++) fresh.apply(this.log[i - 1] as WalEntry);
    Object.assign(this.ledger, {
      auths: fresh.auths,
      byTx: fresh.byTx,
      transactions: fresh.transactions,
      receipts: fresh.receipts,
    });
    this.ledger.appliedLsn = fresh.appliedLsn;
    this.ledger.chain = fresh.chain;
    this.commitLsn = upTo;
  }

  // ── Failover ───────────────────────────────────────────────────────────────

  /** Solo el failover-controller. Exige un epoch estrictamente mayor (RF-BILL-02/08). */
  promote(epoch: number): Promise<ReturnType<BillingNode['replicationState']>> {
    return this.mutex.run(async () => {
      if (epoch <= this.epoch) {
        throw conflict('STALE_EPOCH', `Promotion epoch ${epoch} must be greater than current ${this.epoch}`);
      }
      // Antes de confirmar "todo lo recibido", la memoria debe reflejar lo realmente persistido (R-27).
      await this.reconcileIfSuspect();
      this.epoch = epoch;
      this.role = 'PRIMARY';
      // El antiguo primario quedó cercado por el epoch nuevo: se opera en solitario hasta que vuelva.
      this.solo = true;
      // Todo lo que el pasivo recibió (incluidas entradas cuyo ACK se perdió) pasa a confirmado:
      // el cliente que recibió 503 reintenta con el mismo txId y obtiene la misma autorización.
      this.applyUpTo(this.lastLsn());
      this.peerNext = this.lastLsn() + 1;
      this.peerAckLsn = 0;
      await this.persistState();
      this.obs.roleChanged({ role: 'PRIMARY', epoch, reason: 'promoted by failover-controller' });
      return this.replicationState();
    });
  }

  /** El controller declara caído al pasivo: el primario deja de exigir su ACK (mismo epoch). */
  enterSolo(epoch: number): Promise<ReturnType<BillingNode['replicationState']>> {
    return this.mutex.run(async () => {
      if (this.role !== 'PRIMARY' || epoch !== this.epoch) {
        throw conflict('STALE_EPOCH', `solo mode requires the current primary epoch ${this.epoch}`);
      }
      if (!this.solo) {
        this.solo = true;
        if (this.lastLsn() > this.commitLsn) this.commit(this.lastLsn());
        this.obs.roleChanged({ role: 'PRIMARY', epoch, reason: 'peer declared down: solo mode' });
      }
      return this.replicationState();
    });
  }

  demote(epoch: number): Promise<ReturnType<BillingNode['replicationState']>> {
    return this.mutex.run(async () => {
      await this.becomePassive(Math.max(epoch, this.epoch), 'demoted by failover-controller');
      return this.replicationState();
    });
  }

  private async becomePassive(epoch: number, reason: string): Promise<void> {
    this.solo = false;
    const changed = this.role !== 'PASSIVE' || epoch !== this.epoch;
    this.role = 'PASSIVE';
    this.epoch = Math.max(this.epoch, epoch);
    await this.persistState();
    if (changed) this.obs.roleChanged({ role: 'PASSIVE', epoch: this.epoch, reason });
  }

  private persistState(): Promise<void> {
    return this.store.saveState({ role: this.role, epoch: this.epoch, commitLsn: this.commitLsn });
  }
}
