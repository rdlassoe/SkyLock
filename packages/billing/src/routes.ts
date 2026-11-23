import { HEADER, ProblemError, parseOrThrow, requireChaosToken, type ServiceKit } from '@skylock/shared';
import { z } from 'zod';
import type { BillingConfig } from './config.js';
import type { Authorization, WalEntry } from './domain/ledger.js';
import type { BillingNode } from './domain/node.js';

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const authorizeBody = z.object({
  txId: id,
  amountCents: z.number().int().min(0).max(100_000_000),
  seatFencingToken: z.string().max(40).nullable().optional(),
});
const authParams = z.object({ authId: z.string().uuid() });
const receiptParams = z.object({ receiptId: z.string().uuid() });
const txParams = z.object({ txId: id });
const reasonBody = z.object({ reason: z.string().min(1).max(200) });
const epochBody = z.object({ epoch: z.number().int().min(1), failoverStartedAt: z.number().int().optional() });
const replicateBody = z.object({
  fromNode: z.number().int(),
  epoch: z.number().int().min(1),
  prevLsn: z.number().int().min(0),
  prevEpoch: z.number().int().min(0),
  commitLsn: z.number().int().min(0),
  entries: z
    .array(
      z.object({
        lsn: z.number().int().positive(),
        epoch: z.number().int().positive(),
        op: z.object({ op: z.string() }).passthrough(),
      }),
    )
    .max(5000),
});
const walQuery = z.object({
  from: z.coerce.number().int().min(1),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

const authView = (a: Authorization) => ({
  authId: a.authId,
  txId: a.txId,
  amountCents: a.amountCents,
  status: a.status,
  epoch: a.epoch,
  expiresAt: a.expiresAt,
  transactionId: a.transactionId,
  receiptId: a.receiptId,
});

export function registerBillingRoutes(
  kit: ServiceKit,
  config: BillingConfig,
  node: BillingNode,
  onFailover: (seconds: number) => void,
): void {
  const { app, clock } = kit;
  /** RF-BILL-07: latencia simulada de la "pasarela" (fuera de la sección crítica del WAL). */
  const gateway = async () => {
    if (config.BILLING_LATENCY_MS > 0) await clock.sleep(config.BILLING_LATENCY_MS);
  };

  app.post('/v1/authorizations', async (request, reply) => {
    const body = parseOrThrow(authorizeBody, request.body);
    await gateway();
    const { auth, replay } = await node.authorize(body.txId, body.amountCents);
    if (replay) void reply.header(HEADER.idempotentReplay, 'true');
    return reply.status(201).send(authView(auth));
  });

  app.post('/v1/authorizations/:authId/capture', async (request, reply) => {
    const { authId } = parseOrThrow(authParams, request.params, 'path');
    await gateway();
    const { capture, replay } = await node.capture(authId);
    if (replay) void reply.header(HEADER.idempotentReplay, 'true');
    return capture;
  });

  app.post('/v1/authorizations/:authId/void', async (request) => {
    const { authId } = parseOrThrow(authParams, request.params, 'path');
    return authView(await node.void(authId, 'void'));
  });

  app.post('/v1/authorizations/:authId/refund', async (request) => {
    const { authId } = parseOrThrow(authParams, request.params, 'path');
    const { reason } = parseOrThrow(reasonBody, request.body);
    return authView(await node.refund(authId, reason));
  });

  app.get('/v1/receipts/:receiptId', async (request) => {
    const { receiptId } = parseOrThrow(receiptParams, request.params, 'path');
    const r = node.ledger.receipts.get(receiptId);
    if (!r)
      throw new ProblemError({
        status: 404,
        code: 'NOT_FOUND',
        detail: `Receipt ${receiptId} not found on node ${config.NODE_ID}`,
      });
    return r;
  });

  app.get('/v1/receipts/:receiptId/verify', async (request) => {
    const { receiptId } = parseOrThrow(receiptParams, request.params, 'path');
    const v = node.verifyReceipt(receiptId);
    if (!v) throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `Receipt ${receiptId} not found` });
    return { receiptId, valid: v.valid, expectedHash: v.expectedHash, actualHash: v.receipt.hash };
  });

  app.get('/v1/replication/state', async () => node.replicationState());

  app.get('/v1/audit/ledger', async () => ({
    nodeId: Number(config.NODE_ID),
    role: node.role,
    epoch: node.epoch,
    ...node.ledger.audit(),
  }));

  app.get('/internal/tx/:txId', async (request) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    const a = node.ledger.byTxId(txId);
    return a
      ? { txId, state: a.status, authId: a.authId, receiptId: a.receiptId, epoch: a.epoch }
      : { txId, state: 'UNKNOWN_TX', authId: null, receiptId: null, epoch: null };
  });

  app.post('/internal/replicate', async (request) => {
    const body = parseOrThrow(replicateBody, request.body);
    return node.onReplicate({ ...body, entries: body.entries as unknown as WalEntry[] });
  });

  app.get('/internal/wal', async (request) => {
    const q = parseOrThrow(walQuery, request.query, 'query');
    return node.readWal(q.from, q.limit);
  });

  app.post('/internal/promote', async (request) => {
    requireChaosToken(request.headers, config.CHAOS_TOKEN);
    const body = parseOrThrow(epochBody, request.body);
    const state = await node.promote(body.epoch);
    if (body.failoverStartedAt) onFailover((clock.now() - body.failoverStartedAt) / 1000);
    kit.events.publish('billing_failover', {
      newPrimary: Number(config.NODE_ID),
      epoch: body.epoch,
      phase: 'promoted',
    });
    return state;
  });

  app.post('/internal/demote', async (request) => {
    requireChaosToken(request.headers, config.CHAOS_TOKEN);
    return node.demote(parseOrThrow(epochBody, request.body).epoch);
  });

  app.post('/internal/solo', async (request) => {
    requireChaosToken(request.headers, config.CHAOS_TOKEN);
    return node.enterSolo(parseOrThrow(epochBody, request.body).epoch);
  });
}
