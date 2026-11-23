import { IDEMPOTENCY_MIGRATION, attachDatabase, createService, type ServiceKit } from '@skylock/shared';
import type { BillingConfig } from './config.js';
import { BillingNode } from './domain/node.js';
import { BILLING_WAL_MIGRATION, HttpBillingPeer, PgBillingStore } from './infra.js';
import { createBillingMetrics } from './metrics.js';
import { registerBillingRoutes } from './routes.js';

export const VERSION = '0.4.0';

/** F4: billing activo-pasivo con WAL síncrono, epochs y fencing (ADR-0006). */
export async function buildBilling(config: BillingConfig): Promise<ServiceKit & { node: BillingNode }> {
  let node: BillingNode | null = null;
  const kit = createService({
    config,
    version: VERSION,
    role: () => node?.role ?? 'BOOTING',
    httpTimeoutMs: config.REPLICATION_TIMEOUT_MS,
  });
  const metrics = createBillingMetrics(kit.metrics.registry);
  const pool = await attachDatabase(kit, config.DATABASE_URL, [IDEMPOTENCY_MIGRATION, BILLING_WAL_MIGRATION]);
  node = new BillingNode(
    {
      nodeId: Number(config.NODE_ID),
      initialRole: config.INITIAL_ROLE,
      syncReplication: config.SYNC_REPLICATION,
      replicationTimeoutMs: config.REPLICATION_TIMEOUT_MS,
      holdTtlMs: config.HOLD_TTL_MS,
      heartbeatIntervalMs: config.BILLING_HEARTBEAT_MS,
      reaperIntervalMs: config.HOLD_REAPER_INTERVAL_MS,
      maxBatch: config.WRITE_BATCH_MAX,
    },
    kit.clock,
    new PgBillingStore(pool),
    new HttpBillingPeer(kit.http, config.PEER_URL),
    {
      roleChanged: (i) => {
        metrics.role.set({ node: config.NODE_ID }, i.role === 'PRIMARY' ? 1 : 0);
        kit.logger.info(i, 'billing role changed');
      },
      applied: (e) => {
        if (e.kind === 'expired') metrics.expiredHolds.inc();
      },
      doubleChargePrevented: (reason) => {
        metrics.doubleChargePrevented.inc();
        kit.logger.info({ reason }, 'double charge prevented');
        kit.events.publish('double_charge_prevented', { reason });
      },
      lostEntries: (n) => kit.logger.error({ lost: n }, 'committed WAL entries discarded (async replication)'),
      replicationLag: (lag) => metrics.replicationLagLsn.set(lag),
      warn: (msg, ctx) => kit.logger.debug(ctx ?? {}, msg),
    },
  );
  registerBillingRoutes(kit, config, node, (s) => metrics.failoverSeconds.observe(s));
  await node.start();
  const started = node;
  kit.onShutdown(() => started.stop());
  kit.logger.info(started.replicationState(), 'billing node started');
  return Object.assign(kit, { node });
}
