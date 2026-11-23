import { IDEMPOTENCY_MIGRATION, attachDatabase, createService, type ServiceKit } from '@skylock/shared';
import type { PricingConfig } from './config.js';
import { GossipNode } from './domain/gossip.js';
import { PricingState, type GossipRecord } from './domain/records.js';
import { HttpGossipTransport, PRICING_SNAPSHOT_MIGRATION, PgSnapshotStore, pollOccupancy } from './infra.js';
import { createPricingMetrics } from './metrics.js';
import { registerPricingRoutes } from './routes.js';

export const VERSION = '0.3.0';

/** F3: réplica de pricing sin líder con gossip push-pull, LWW y precio derivado. */
export async function buildPricing(config: PricingConfig): Promise<ServiceKit & { gossip: GossipNode }> {
  const kit = createService({ config, version: VERSION, role: () => 'PEER', httpTimeoutMs: config.RPC_TIMEOUT_MS });
  const metrics = createPricingMetrics(kit.metrics.registry);
  const pool = await attachDatabase(kit, config.DATABASE_URL, [IDEMPOTENCY_MIGRATION, PRICING_SNAPSHOT_MIGRATION]);

  const state = new PricingState(config.NODE_ID, kit.clock, {
    maxClockSkewMs: config.MAX_CLOCK_SKEW_MS,
    demandWindowMs: config.DEMAND_WINDOW_MS,
    bucketMs: config.DEMAND_BUCKET_MS,
    demandNormalizer: config.DEMAND_NORMALIZER,
    price: { alpha: config.SURGE_ALPHA, beta: config.SURGE_BETA, surgeCap: config.SURGE_CAP },
  });

  // price_updated se emite cuando cambia la cotización de una zona en ESTA réplica (por escritura
  // local o por merge): el panel ve así cómo el cambio se propaga réplica a réplica.
  const lastPrice = new Map<string, number>();
  const notify = (eventId: string, zone: string): void => {
    const q = state.quote(eventId, zone);
    if (!q) return;
    const k = `${eventId}|${zone}`;
    if (lastPrice.get(k) === q.currentPrice) return;
    lastPrice.set(k, q.currentPrice);
    kit.events.publish('price_updated', { eventId, ...q });
  };
  const notifyRecords = (recs: GossipRecord[]): void => {
    for (const k of new Set(recs.map((r) => `${r.eventId}|${r.zone}`))) {
      const [eventId, zone] = k.split('|') as [string, string];
      notify(eventId, zone);
    }
  };

  const gossip = new GossipNode(
    {
      nodeId: config.NODE_ID,
      peers: Object.keys(config.PEERS),
      intervalMs: config.GOSSIP_INTERVAL_MS,
      fanout: config.GOSSIP_FANOUT,
      jitter: config.GOSSIP_JITTER,
      rpcTimeoutMs: config.RPC_TIMEOUT_MS,
      staleAfterMs: config.STALE_AFTER_MS || 3 * config.GOSSIP_INTERVAL_MS,
      snapshotIntervalMs: config.SNAPSHOT_INTERVAL_MS,
    },
    state,
    kit.clock,
    kit.rng,
    new HttpGossipTransport(kit.http, config.PEERS),
    new PgSnapshotStore(pool),
    {
      merged: (r, from) => {
        metrics.gossipRejectedFuture.inc(r.rejectedFuture);
        if (r.rejectedFuture > 0)
          kit.logger.warn({ from, rejected: r.rejectedFuture }, 'records from the future rejected');
        notifyRecords(r.changed);
      },
      convergedChanged: (c) => {
        metrics.converged.set(c ? 1 : 0);
        if (c) kit.events.publish('gossip_converged', { digestHash: state.digest().hash, records: state.size() });
      },
      round: (i) => {
        metrics.gossipRounds.inc();
        metrics.gossipBytes.inc({ direction: 'out' }, i.bytesOut);
        metrics.gossipBytes.inc({ direction: 'in' }, i.bytesIn);
      },
      warn: (msg, ctx) => kit.logger.debug(ctx ?? {}, msg),
    },
  );

  registerPricingRoutes(kit, gossip, pool, notify);
  kit.health.addReadyCheck('gossip', async () => ({ ok: true, detail: gossip.isStale() ? 'stale' : 'fresh' }));

  await gossip.start();
  kit.logger.info({ records: state.size(), digest: state.digest().hash }, 'snapshot loaded');

  let polling = true;
  const pollLoop = (async () => {
    while (polling) {
      try {
        await kit.clock.sleep(config.OCCUPANCY_POLL_MS);
        if (!polling) break;
        await pollOccupancy(kit.http, config.OCCUPANCY_SOURCE_URLS, state, kit.logger);
        for (const ev of state.events()) for (const z of state.zones(ev)) notify(ev, z);
      } catch (err) {
        kit.logger.warn({ err: (err as Error).message }, 'occupancy poll failed');
      }
    }
  })();
  kit.onShutdown(async () => {
    polling = false;
    await gossip.stop(); // guarda el snapshot final
    await Promise.race([pollLoop, kit.clock.sleep(config.OCCUPANCY_POLL_MS + 1000)]);
  });
  return Object.assign(kit, { gossip });
}
