import { ProblemError, requestHash, type Clock, type RequestContext } from '@skylock/shared';
import { v5 as uuidv5 } from 'uuid';
import {
  TERMINAL,
  type Ack,
  type BillingPort,
  type PhaseLog,
  type PricingPort,
  type SeatLockPort,
  type TxRecord,
  type TxRepository,
  type TxState,
  type Vote,
} from './ports.js';

/** Namespace fijo: `txId = uuidv5(Idempotency-Key)` ⇒ el mismo key es la misma transacción en todo el sistema. */
export const TX_NAMESPACE = '6f1c8a52-3d4e-4b7a-9c2f-1e5d8b7a4c30';

export interface CoordinatorConfig {
  prepareTimeoutMs: number;
  commitTimeoutMs: number;
  reservationDeadlineMs: number;
  lockTtlMs: number;
  pricingTimeoutMs: number;
  /** Antigüedad mínima de una tx no terminal para que la tome el recovery (2 × prepare). */
  recoveryAfterMs: number;
  quorumMode: 'all' | 'majority_of_participants';
}

export interface CoordinatorObserver {
  transition(tx: TxRecord, from: TxState | null): void;
  phase(entry: PhaseLog, tx: TxRecord): void;
  indoubt(tx: TxRecord): void;
  compensation(tx: TxRecord): void;
}

export const silentCoordinatorObserver: CoordinatorObserver = {
  transition: () => undefined,
  phase: () => undefined,
  indoubt: () => undefined,
  compensation: () => undefined,
};

export interface ReserveInput {
  idempotencyKey: string;
  eventId: string;
  seatIds: string[];
  userId: string | null;
}

export interface ReserveOutcome {
  tx: TxRecord;
  replay: boolean;
}

/** Convención de ids de seat-lock: `${eventId}:${zone}:${seatNumber}` (ver seat-lock `expandSeats`). */
export function zoneOf(eventId: string, seatId: string): string | null {
  const prefix = `${eventId}:`;
  if (!seatId.startsWith(prefix)) return null;
  const rest = seatId.slice(prefix.length).split(':');
  return rest.length === 2 && rest[0] ? rest[0] : null;
}

/**
 * Coordinador 2PC (ADR-0005). Reglas que hacen posible el recovery:
 *  1. **WAL antes de actuar**: el estado y cada decisión se persisten ANTES de la siguiente fase.
 *  2. **Commit point** = persistir `decision=COMMIT`. Antes ⇒ abort presunto; después ⇒ se completa
 *     el commit (o, si un participante rompió su promesa por lease vencido, se compensa).
 *  3. Todas las llamadas a participantes son idempotentes por txId, así que re-drive es seguro.
 */
export class Coordinator {
  private readonly active = new Set<string>();

  constructor(
    private readonly cfg: CoordinatorConfig,
    private readonly clock: Clock,
    private readonly repo: TxRepository,
    private readonly seat: SeatLockPort,
    private readonly billing: BillingPort,
    private readonly pricing: PricingPort,
    private readonly obs: CoordinatorObserver = silentCoordinatorObserver,
  ) {}

  static txIdFor(idempotencyKey: string): string {
    return uuidv5(idempotencyKey, TX_NAMESPACE);
  }

  // ── Camino síncrono de una reserva ─────────────────────────────────────────

  async reserve(input: ReserveInput, ctx: RequestContext | undefined): Promise<ReserveOutcome> {
    const txId = Coordinator.txIdFor(input.idempotencyKey);
    const hash = requestHash('POST', '/v1/reservations', {
      eventId: input.eventId,
      seatIds: [...input.seatIds].sort(),
    });
    const existing = await this.repo.get(txId);
    if (existing) return this.replay(existing, hash);

    const zones: Record<string, number> = {};
    for (const s of input.seatIds) {
      const z = zoneOf(input.eventId, s);
      if (!z)
        throw new ProblemError({
          status: 400,
          code: 'VALIDATION_ERROR',
          detail: `Seat ${s} does not belong to event ${input.eventId}`,
        });
      zones[z] = (zones[z] ?? 0) + 1;
    }
    // RF-BOOK-09: sin quórum de participantes disponibles, rechazo rápido SIN crear transacción.
    if (!this.seat.ready() || !this.billing.ready()) {
      throw new ProblemError({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        detail: `Participants not ready (seat-lock: ${this.seat.ready()}, billing: ${this.billing.ready()})`,
        retryable: true,
        retryAfterMs: 1000,
      });
    }
    const deadlineAt = ctx?.deadlineAt ?? this.clock.monotonicMs() + this.cfg.reservationDeadlineMs;
    const left = () => Math.floor(deadlineAt - this.clock.monotonicMs());

    // Precio congelado para la transacción (RF-BOOK-07: registra demanda antes de preparar).
    const tp = this.clock.now();
    const quote = await this.pricing.quote(
      ctx,
      txId,
      input.eventId,
      zones,
      Math.min(this.cfg.pricingTimeoutMs, Math.max(1, left())),
    );
    if (!quote) {
      throw new ProblemError({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        detail: 'No price available for the requested seats',
        retryAfterMs: 1000,
      });
    }

    const now = this.clock.now();
    const rec: TxRecord = {
      id: txId,
      idempotencyKey: input.idempotencyKey,
      requestHash: hash,
      correlationId: ctx?.correlationId ?? txId,
      userId: input.userId,
      eventId: input.eventId,
      seatIds: [...input.seatIds],
      amountCents: quote.totalCents,
      state: 'PREPARING',
      decision: null,
      reason: null,
      fencingToken: null,
      authId: null,
      receiptId: null,
      seatPhase: 'NONE',
      billingPhase: 'NONE',
      traceId: ctx?.trace.traceId ?? '',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    // WAL: la transacción existe (PREPARING) antes de contactar a ningún participante.
    if ((await this.repo.insert(rec)) === 'exists') {
      return this.replay((await this.repo.get(txId)) as TxRecord, hash);
    }
    this.obs.transition(rec, null);
    this.active.add(txId);
    try {
      await this.record(rec, {
        phase: 'pricing',
        participant: 'pricing',
        startedAt: tp,
        durationMs: now - tp,
        outcome: 'ok',
        httpStatus: 200,
        detail: `total ${quote.totalCents}`,
      });
      return { tx: await this.prepareAndDecide(rec, ctx, left), replay: false };
    } finally {
      this.active.delete(txId);
    }
  }

  private replay(existing: TxRecord, hash: string): ReserveOutcome {
    if (existing.requestHash !== hash) {
      throw new ProblemError({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSE',
        detail: 'Idempotency-Key already used for a different reservation',
      });
    }
    return { tx: existing, replay: true };
  }

  private async prepareAndDecide(tx: TxRecord, ctx: RequestContext | undefined, left: () => number): Promise<TxRecord> {
    const budget = Math.min(this.cfg.prepareTimeoutMs, left());
    if (budget <= 0) return this.decideAbort(tx, 'DEADLINE_EXCEEDED', 'deadline exhausted before prepare');
    const t0 = this.clock.now();
    // RF-BOOK-01: prepare en paralelo a TODOS los participantes.
    const [seatVote, billVote] = await Promise.all([
      this.seat.lock(ctx, { txId: tx.id, eventId: tx.eventId, seatIds: tx.seatIds, ttlMs: this.cfg.lockTtlMs }, budget),
      this.billing.authorize(ctx, tx.id, tx.amountCents, budget),
    ]);
    const dur = this.clock.now() - t0;
    await this.record(tx, voteLog('seat-lock', t0, dur, seatVote));
    await this.record(tx, voteLog('billing', t0, dur, billVote));
    let cur = await this.transition(tx, {
      fencingToken: seatVote.ok ? (seatVote.fencingToken ?? null) : null,
      authId: billVote.ok ? (billVote.authId ?? null) : null,
      seatPhase: seatVote.ok ? 'PREPARED' : 'NONE',
      billingPhase: billVote.ok ? 'PREPARED' : 'NONE',
    });

    const yes = [seatVote, billVote].filter((v) => v.ok).length;
    // QUORUM_MODE=all (default y único seguro para dinero y asientos): todos deben votar sí.
    // Con 2 participantes la mayoría también es 2: el modo experimental no relaja nada aquí (ADR-0005 §1).
    const participants = 2;
    const required = this.cfg.quorumMode === 'all' ? participants : Math.floor(participants / 2) + 1;
    if (yes >= required && left() > 0) {
      // COMMIT POINT: a partir de aquí la reserva se completa o se compensa, nunca se "olvida".
      cur = await this.transition(cur, { state: 'COMMITTING', decision: 'COMMIT' });
      await this.record(cur, {
        phase: 'decision',
        participant: 'coordinator',
        startedAt: this.clock.now(),
        durationMs: 0,
        outcome: 'ok',
        httpStatus: null,
        detail: 'COMMIT',
      });
      return this.commitPhase(cur, Math.min(this.cfg.commitTimeoutMs, Math.max(this.cfg.commitTimeoutMs / 2, left())));
    }
    const reason =
      !seatVote.ok && seatVote.kind === 'rejected'
        ? 'SEATS_UNAVAILABLE'
        : left() <= 0
          ? 'DEADLINE_EXCEEDED'
          : 'DEPENDENCY_UNAVAILABLE';
    const detail = [seatVote, billVote]
      .filter((v): v is Extract<Vote, { ok: false }> => !v.ok)
      .map((v) => `${v.code}: ${v.detail}`)
      .join('; ');
    return this.decideAbort(cur, reason, detail || 'deadline exhausted after prepare');
  }

  private async decideAbort(tx: TxRecord, reason: string, detail: string): Promise<TxRecord> {
    const cur = await this.transition(tx, { state: 'ABORTING', decision: 'ABORT', reason });
    await this.record(cur, {
      phase: 'decision',
      participant: 'coordinator',
      startedAt: this.clock.now(),
      durationMs: 0,
      outcome: 'ok',
      httpStatus: null,
      detail: `ABORT ${reason}: ${detail}`,
    });
    return this.abortPhase(cur, this.cfg.commitTimeoutMs);
  }

  // ── Fase 2 ─────────────────────────────────────────────────────────────────

  private async commitPhase(tx: TxRecord, timeoutMs: number): Promise<TxRecord> {
    const t0 = this.clock.now();
    const [seatAck, billAck] = await Promise.all([
      tx.seatPhase === 'COMMITTED' ? null : this.seat.confirm(tx.id, tx.fencingToken ?? '', timeoutMs),
      tx.billingPhase === 'COMMITTED' ? null : this.billing.capture(tx.authId ?? '', timeoutMs),
    ]);
    const dur = this.clock.now() - t0;
    if (seatAck) await this.record(tx, ackLog('commit', 'seat-lock', t0, dur, seatAck));
    if (billAck) await this.record(tx, ackLog('commit', 'billing', t0, dur, billAck));
    const patch: Partial<TxRecord> = { attempts: tx.attempts + 1 };
    if (seatAck?.ok) patch.seatPhase = 'COMMITTED';
    if (billAck?.ok) {
      patch.billingPhase = 'COMMITTED';
      if (billAck.receiptId) patch.receiptId = billAck.receiptId;
    }
    let cur = await this.transition(tx, patch);
    if (cur.seatPhase === 'COMMITTED' && cur.billingPhase === 'COMMITTED') {
      return this.transition(cur, { state: 'COMMITTED', completedAt: this.clock.now() });
    }
    const unknown =
      (seatAck && !seatAck.ok && seatAck.code === 'UNKNOWN_TX') ||
      (billAck && !billAck.ok && billAck.code === 'UNKNOWN_TX');
    if (unknown) {
      cur = await this.transition(cur, { state: 'UNKNOWN', reason: 'participant lost the prepared transaction' });
      this.obs.indoubt(cur);
      return cur;
    }
    const broken = (seatAck && !seatAck.ok && seatAck.permanent) || (billAck && !billAck.ok && billAck.permanent);
    if (broken) {
      // RF-BOOK-06: un participante preparado rompió su promesa (lease/hold vencido): saga de compensación.
      const which =
        seatAck && !seatAck.ok && seatAck.permanent
          ? `seat-lock ${seatAck.code}`
          : `billing ${billAck && !billAck.ok ? billAck.code : ''}`;
      cur = await this.transition(cur, { state: 'COMPENSATING', reason: `commit impossible: ${which}` });
      this.obs.compensation(cur);
      return this.compensatePhase(cur, this.cfg.commitTimeoutMs);
    }
    return cur; // fallo transitorio: queda COMMITTING; el recovery lo completará
  }

  private async abortPhase(tx: TxRecord, timeoutMs: number): Promise<TxRecord> {
    const t0 = this.clock.now();
    const seatTask = async (): Promise<Ack | null> => {
      if (tx.seatPhase === 'ABORTED') return null;
      return this.seat.release(tx.id, tx.fencingToken, timeoutMs);
    };
    const billTask = async (): Promise<{ ack: Ack | null; authId: string | null }> => {
      if (tx.billingPhase === 'ABORTED') return { ack: null, authId: tx.authId };
      let authId = tx.authId;
      if (!authId) {
        // El prepare de billing pudo completarse aunque su respuesta se perdiera: se consulta por txId.
        const st = await this.billing.status(tx.id, timeoutMs);
        if (!st)
          return {
            ack: {
              ok: false,
              permanent: false,
              code: 'DEPENDENCY_UNAVAILABLE',
              status: null,
              detail: 'billing status unavailable',
            },
            authId: null,
          };
        if (st.state === 'UNKNOWN_TX' || st.state === 'VOIDED' || st.state === 'EXPIRED')
          return { ack: { ok: true, status: 200 }, authId: null };
        authId = st.authId;
      }
      return { ack: await this.billing.void(authId ?? '', timeoutMs), authId };
    };
    const [seatAck, bill] = await Promise.all([seatTask(), billTask()]);
    const dur = this.clock.now() - t0;
    if (seatAck) await this.record(tx, ackLog('abort', 'seat-lock', t0, dur, seatAck));
    if (bill.ack) await this.record(tx, ackLog('abort', 'billing', t0, dur, bill.ack));
    const patch: Partial<TxRecord> = { attempts: tx.attempts + 1, authId: bill.authId };
    if (seatAck === null || seatAck.ok) patch.seatPhase = 'ABORTED';
    if (bill.ack === null || bill.ack.ok) patch.billingPhase = 'ABORTED';
    const cur = await this.transition(tx, patch);
    if (cur.seatPhase === 'ABORTED' && cur.billingPhase === 'ABORTED') {
      return this.transition(cur, { state: 'ABORTED', completedAt: this.clock.now() });
    }
    return cur; // queda ABORTING; el recovery reintenta (abort es idempotente)
  }

  private async compensatePhase(tx: TxRecord, timeoutMs: number): Promise<TxRecord> {
    const t0 = this.clock.now();
    const seatTask = async (): Promise<Ack | null> => {
      if (tx.seatPhase === 'COMPENSATED' || tx.seatPhase === 'ABORTED') return null;
      const st = await this.seat.status(tx.id, timeoutMs);
      if (!st)
        return {
          ok: false,
          permanent: false,
          code: 'DEPENDENCY_UNAVAILABLE',
          status: null,
          detail: 'seat-lock status unavailable',
        };
      if (st.state === 'SOLD')
        return this.seat.compensate(tx.id, st.fencingToken ?? tx.fencingToken ?? '', 'saga compensation', timeoutMs);
      if (st.state === 'LOCKED') return this.seat.release(tx.id, st.fencingToken, timeoutMs);
      return { ok: true, status: 200 }; // ya liberado/expirado/compensado
    };
    const billTask = async (): Promise<Ack | null> => {
      if (tx.billingPhase === 'COMPENSATED' || tx.billingPhase === 'ABORTED') return null;
      let authId = tx.authId;
      if (!authId) {
        const st = await this.billing.status(tx.id, timeoutMs);
        if (!st)
          return {
            ok: false,
            permanent: false,
            code: 'DEPENDENCY_UNAVAILABLE',
            status: null,
            detail: 'billing status unavailable',
          };
        if (!st.authId) return { ok: true, status: 200 };
        authId = st.authId;
      }
      return this.billing.refund(authId, 'saga compensation', timeoutMs); // CAPTURED ⇒ reembolso; HELD ⇒ anulación
    };
    const [seatAck, billAck] = await Promise.all([seatTask(), billTask()]);
    const dur = this.clock.now() - t0;
    if (seatAck) await this.record(tx, ackLog('compensate', 'seat-lock', t0, dur, seatAck));
    if (billAck) await this.record(tx, ackLog('compensate', 'billing', t0, dur, billAck));
    const patch: Partial<TxRecord> = { attempts: tx.attempts + 1 };
    if (seatAck === null || seatAck.ok) patch.seatPhase = tx.seatPhase === 'ABORTED' ? 'ABORTED' : 'COMPENSATED';
    if (billAck === null || billAck.ok) patch.billingPhase = tx.billingPhase === 'ABORTED' ? 'ABORTED' : 'COMPENSATED';
    const cur = await this.transition(tx, patch);
    const done = (p: string) => p === 'COMPENSATED' || p === 'ABORTED';
    if (done(cur.seatPhase) && done(cur.billingPhase))
      return this.transition(cur, { state: 'COMPENSATED', completedAt: this.clock.now() });
    return cur;
  }

  // ── Recovery daemon (RF-BOOK-03) ───────────────────────────────────────────

  /** Una pasada: re-conduce cada transacción no terminal y sin actividad reciente. Nunca "adivina". */
  async recoverOnce(): Promise<{
    scanned: number;
    committed: number;
    aborted: number;
    compensated: number;
    unknown: number;
  }> {
    const now = this.clock.now();
    const stale = (await this.repo.claimStale(this.cfg.recoveryAfterMs, now, 200)).filter(
      (t) => !this.active.has(t.id),
    );
    const out = { scanned: stale.length, committed: 0, aborted: 0, compensated: 0, unknown: 0 };
    for (const tx of stale) {
      this.active.add(tx.id);
      try {
        const end = await this.recoverOne(tx);
        if (end.state === 'COMMITTED') out.committed++;
        else if (end.state === 'ABORTED') out.aborted++;
        else if (end.state === 'COMPENSATED') out.compensated++;
        else if (end.state === 'UNKNOWN') out.unknown++;
      } finally {
        this.active.delete(tx.id);
      }
    }
    return out;
  }

  private async recoverOne(tx: TxRecord): Promise<TxRecord> {
    const t = this.cfg.commitTimeoutMs;
    await this.record(tx, {
      phase: 'recovery',
      participant: 'coordinator',
      startedAt: this.clock.now(),
      durationMs: null,
      outcome: 'ok',
      httpStatus: null,
      detail: `re-drive from ${tx.state}`,
    });
    switch (tx.state) {
      case 'INIT':
      case 'PREPARING':
      case 'PREPARED': {
        // Sin decisión persistida ⇒ ABORT presunto: nadie pudo recibir un commit.
        const [seatSt, billSt] = await Promise.all([this.seat.status(tx.id, t), this.billing.status(tx.id, t)]);
        const cur = await this.transition(tx, {
          fencingToken: tx.fencingToken ?? seatSt?.fencingToken ?? null,
          authId: tx.authId ?? billSt?.authId ?? null,
        });
        return this.decideAbort(cur, 'PRESUMED_ABORT', 'coordinator restarted before the commit point');
      }
      case 'COMMITTING': {
        if (tx.seatPhase !== 'COMMITTED' && tx.fencingToken)
          await this.seat.renew(tx.id, tx.fencingToken, this.cfg.lockTtlMs, t);
        return this.commitPhase(tx, t);
      }
      case 'ABORTING':
        return this.abortPhase(tx, t);
      case 'COMPENSATING':
        return this.compensatePhase(tx, t);
      case 'UNKNOWN': {
        // Resolución por el estado real de los participantes (su log), no por suposición.
        const [seatSt, billSt] = await Promise.all([this.seat.status(tx.id, t), this.billing.status(tx.id, t)]);
        if (!seatSt || !billSt) return tx;
        if (seatSt.state === 'SOLD' && billSt.state === 'CAPTURED') {
          return this.transition(tx, {
            state: 'COMMITTED',
            seatPhase: 'COMMITTED',
            billingPhase: 'COMMITTED',
            receiptId: billSt.receiptId,
            completedAt: this.clock.now(),
          });
        }
        const cur = await this.transition(tx, { state: 'COMPENSATING', authId: tx.authId ?? billSt.authId });
        this.obs.compensation(cur);
        return this.compensatePhase(cur, t);
      }
      default:
        return tx;
    }
  }

  // ── Utilidades ─────────────────────────────────────────────────────────────

  private async transition(tx: TxRecord, patch: Partial<TxRecord>): Promise<TxRecord> {
    const next = await this.repo.update(tx.id, { ...patch, updatedAt: this.clock.now() });
    if (patch.state && patch.state !== tx.state) this.obs.transition(next, tx.state);
    return next;
  }

  private async record(tx: TxRecord, entry: PhaseLog): Promise<void> {
    await this.repo.log(tx.id, entry);
    this.obs.phase(entry, tx);
  }

  isTerminal(tx: TxRecord): boolean {
    return TERMINAL.has(tx.state);
  }
}

function voteLog(participant: 'seat-lock' | 'billing', startedAt: number, durationMs: number, v: Vote): PhaseLog {
  return {
    phase: 'prepare',
    participant,
    startedAt,
    durationMs,
    outcome: v.ok ? 'ok' : v.code === 'TIMEOUT' ? 'timeout' : 'error',
    httpStatus: v.ok ? 201 : v.status,
    detail: v.ok ? (v.fencingToken ? `token ${v.fencingToken}` : `auth ${v.authId ?? ''}`) : `${v.code}: ${v.detail}`,
  };
}

function ackLog(
  phase: PhaseLog['phase'],
  participant: 'seat-lock' | 'billing',
  startedAt: number,
  durationMs: number,
  a: Ack,
): PhaseLog {
  return {
    phase,
    participant,
    startedAt,
    durationMs,
    outcome: a.ok ? 'ok' : a.code === 'TIMEOUT' ? 'timeout' : 'error',
    httpStatus: a.status,
    detail: a.ok ? null : `${a.code}: ${a.detail}`,
  };
}
