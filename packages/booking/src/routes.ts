import { HEADER, ProblemError, parseOrThrow, requireChaosToken, type ServiceKit } from '@skylock/shared';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Coordinator } from './domain/coordinator.js';
import type { TxRecord, TxState } from './domain/ports.js';
import type { PgTxRepository } from './infra/pg-repo.js';

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const reserveBody = z.object({
  eventId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  seatIds: z
    .array(id)
    .min(1)
    .max(10)
    .refine((a) => new Set(a).size === a.length, 'seatIds repetidos'),
  userId: z.string().max(128).optional(),
});
const STATES = [
  'INIT',
  'PREPARING',
  'PREPARED',
  'COMMITTING',
  'COMMITTED',
  'ABORTING',
  'ABORTED',
  'COMPENSATING',
  'COMPENSATED',
  'UNKNOWN',
] as const;
const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  state: z.enum(STATES).optional(),
});
const txParams = z.object({ txId: z.string().uuid() });

const result = (tx: TxRecord) => ({
  transactionId: tx.id,
  status: tx.state,
  receiptUrl: tx.receiptId ? `/v1/receipts/${tx.receiptId}` : null,
  totalCents: tx.amountCents,
  traceId: tx.traceId,
});

const summary = (tx: TxRecord) => ({
  transactionId: tx.id,
  state: tx.state,
  eventId: tx.eventId,
  seatIds: tx.seatIds,
  amountCents: tx.amountCents,
  createdAt: tx.createdAt,
  durationMs: tx.completedAt ? tx.completedAt - tx.createdAt : null,
});

const ABORT_STATES: ReadonlySet<TxState> = new Set(['ABORTING', 'ABORTED']);

/** Traduce el estado de la tx al contrato HTTP de booking.yaml. */
function respond(reply: FastifyReply, tx: TxRecord): FastifyReply {
  if (tx.state === 'COMMITTED') return reply.status(201).send(result(tx));
  if (ABORT_STATES.has(tx.state) || tx.state === 'COMPENSATED') {
    const reason = tx.reason ?? '';
    if (reason === 'SEATS_UNAVAILABLE' || tx.state === 'COMPENSATED') {
      throw new ProblemError({
        status: 409,
        code: 'SEATS_UNAVAILABLE',
        detail: `Reservation ${tx.id} ${tx.state.toLowerCase()}: seats not available`,
      });
    }
    if (reason === 'DEADLINE_EXCEEDED') {
      throw new ProblemError({
        status: 504,
        code: 'DEADLINE_EXCEEDED',
        detail: `Reservation ${tx.id} aborted: deadline exhausted`,
      });
    }
    throw new ProblemError({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      detail: `Reservation ${tx.id} aborted: ${reason}`,
      retryable: true,
      retryAfterMs: 1000,
    });
  }
  // Decisión tomada pero fase 2 en curso (o in-doubt): el recovery la terminará.
  return reply.status(202).send(result(tx));
}

export function registerBookingRoutes(kit: ServiceKit, coord: Coordinator, repo: PgTxRepository): void {
  const { app } = kit;

  app.post('/v1/reservations', async (request, reply) => {
    const key = request.headers[HEADER.idempotencyKey];
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
      throw new ProblemError({
        status: 400,
        code: 'VALIDATION_ERROR',
        detail: 'Idempotency-Key header (8..128 chars) is required',
      });
    }
    const body = parseOrThrow(reserveBody, request.body);
    const { tx, replay } = await coord.reserve(
      {
        idempotencyKey: key,
        eventId: body.eventId,
        seatIds: body.seatIds,
        userId: request.ctx.userId ?? body.userId ?? null,
      },
      request.ctx,
    );
    if (replay) void reply.header(HEADER.idempotentReplay, 'true');
    return respond(reply, tx);
  });

  app.get('/v1/reservations', async (request) => {
    const q = parseOrThrow(listQuery, request.query, 'query');
    return (await repo.list(q.limit, q.state)).map(summary);
  });

  app.get('/v1/reservations/:txId', async (request) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    const tx = await repo.get(txId);
    if (!tx) throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `Reservation ${txId} not found` });
    return {
      ...summary(tx),
      correlationId: tx.correlationId,
      decision: tx.decision,
      reason: tx.reason,
      fencingToken: tx.fencingToken,
      authId: tx.authId,
      receiptId: tx.receiptId,
      seatPhase: tx.seatPhase,
      billingPhase: tx.billingPhase,
      attempts: tx.attempts,
      traceId: tx.traceId,
      phases: await repo.logs(tx.id),
    };
  });

  app.get('/v1/audit/summary', async (request) => {
    const q = parseOrThrow(z.object({ eventId: z.string().optional() }), request.query, 'query');
    return {
      byState: await repo.countByState(),
      nonTerminalOlderThan30s: await repo.nonTerminalOlderThan(30_000, kit.clock.now()),
      committed: q.eventId ? await repo.committedFor(q.eventId) : [],
    };
  });

  app.post('/internal/recovery/run', async (request) => {
    requireChaosToken(request.headers, kit.config.CHAOS_TOKEN);
    return coord.recoverOnce();
  });
}
