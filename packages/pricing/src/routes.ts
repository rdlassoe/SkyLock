import {
  HEADER,
  PgIdempotencyStore,
  ProblemError,
  parseOrThrow,
  requestHash,
  requireAdminToken,
  runIdempotent,
  type ServiceKit,
} from '@skylock/shared';
import type pg from 'pg';
import { z } from 'zod';
import type { GossipNode } from './domain/gossip.js';
import type { GossipRecord, ZonePrice } from './domain/records.js';

const eventParams = z.object({ eventId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const zone = z.string().regex(/^[A-Za-z0-9_-]{1,16}$/);
const demandBody = z.object({ zone, delta: z.number().int().min(1).max(100) });
const rebaseBody = z.object({ zone, basePrice: z.number().int().min(0).max(100_000_000) });
const digestEntry = z.tuple([z.number(), z.string(), z.number()]);
const digestSchema = z.object({
  nodeId: z.string(),
  versionVector: z.record(z.number()),
  entries: z.record(digestEntry),
  hash: z.string(),
});
const recordSchema = z
  .object({
    kind: z.enum(['base', 'occupancy', 'demand']),
    key: z.string().max(200),
    eventId: z.string(),
    zone: z.string(),
    updatedAt: z.number().int(),
    origin: z.string(),
    version: z.number().int().min(0),
  })
  .passthrough();
const pullBody = z.object({ fromNode: z.string(), round: z.number().int().min(0), digest: digestSchema });
const pushBody = z.object({ fromNode: z.string(), records: z.array(recordSchema).max(10_000) });

const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;

export function registerPricingRoutes(
  kit: ServiceKit,
  node: GossipNode,
  pool: pg.Pool,
  onLocalWrite: (eventId: string, zone: string) => void,
): void {
  const { app } = kit;
  const state = node.state;
  const idempotency = new PgIdempotencyStore(pool);

  const quoteOr404 = (eventId: string, z: string): ZonePrice => {
    const q = state.quote(eventId, z);
    if (!q) throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `No base price for ${eventId}/${z}` });
    return q;
  };

  app.get('/v1/pricing/:eventId', async (request) => {
    const { eventId } = parseOrThrow(eventParams, request.params, 'path');
    const zones = state.zones(eventId);
    if (zones.length === 0)
      throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `No pricing for ${eventId}` });
    const status = node.status();
    return {
      eventId,
      nodeId: node.cfg.nodeId,
      stale: status.stale,
      ageMs: status.ageMs,
      converged: status.converged,
      zones: zones.map((z) => quoteOr404(eventId, z)),
    };
  });

  /** RF-PRICE-08: el delta se aplica una sola vez por Idempotency-Key (en esta réplica). */
  app.post('/v1/pricing/:eventId/demand', async (request, reply) => {
    const { eventId } = parseOrThrow(eventParams, request.params, 'path');
    const body = parseOrThrow(demandBody, request.body);
    const key = request.headers[HEADER.idempotencyKey];
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
      throw new ProblemError({ status: 400, code: 'VALIDATION_ERROR', detail: 'Idempotency-Key header is required' });
    }
    quoteOr404(eventId, body.zone);
    const result = await runIdempotent(
      idempotency,
      {
        key: `demand:${key}`,
        hash: requestHash('POST', `/v1/pricing/${eventId}/demand`, body),
        nowMs: kit.clock.now(),
        ttlMs: IDEMPOTENCY_TTL_MS,
      },
      async () => {
        state.addDemand(eventId, body.zone, body.delta);
        onLocalWrite(eventId, body.zone);
        return { status: 200, body: quoteOr404(eventId, body.zone) };
      },
    );
    if (result.replay) void reply.header(HEADER.idempotentReplay, 'true');
    return reply.status(result.status).send(result.body);
  });

  app.post('/v1/pricing/:eventId/rebase', async (request) => {
    requireAdminToken(request.headers, kit.config.ADMIN_TOKEN);
    const { eventId } = parseOrThrow(eventParams, request.params, 'path');
    const body = parseOrThrow(rebaseBody, request.body);
    const rec = state.rebase(eventId, body.zone, body.basePrice);
    onLocalWrite(eventId, body.zone);
    return { record: rec, quote: quoteOr404(eventId, body.zone) };
  });

  app.get('/v1/gossip/state', async () => node.status());
  app.get('/internal/gossip/digest', async () => state.digest());
  app.post('/internal/gossip/pull', async (request) => node.onPull(parseOrThrow(pullBody, request.body)));
  app.post('/internal/gossip/push', async (request) => {
    const body = parseOrThrow(pushBody, request.body);
    return node.onPush({ fromNode: body.fromNode, records: body.records as unknown as GossipRecord[] });
  });
}
