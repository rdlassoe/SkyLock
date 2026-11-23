import { IDEMPOTENCY_MIGRATION, attachDatabase, createService, type ServiceKit } from '@skylock/shared';
import type { SeatLockConfig } from './config.js';
import { SeatLockNode, type NodeObserver } from './domain/node.js';
import { HttpPeerTransport } from './infra/http-transport.js';
import { PgLogStore, SEATLOCK_LOG_MIGRATION } from './infra/pg-store.js';
import { createSeatLockMetrics, type SeatLockMetrics } from './metrics.js';
import { registerSeatLockRoutes } from './routes.js';

export const VERSION = '0.2.0';

/** Traduce los efectos del dominio a logs estructurados, métricas y eventos SSE. */
function observer(kit: ServiceKit, metrics: SeatLockMetrics): NodeObserver {
  return {
    bully: (m) => {
      metrics.bullyMessages.inc({ type: m.type });
      // Evidencia del criterio "Bully demostrado" (§17): cada mensaje queda en el log.
      kit.logger.info({ bully: m.type, from: m.from, to: m.to, term: m.term, detail: m.detail }, 'bully');
    },
    roleChanged: (i) => {
      metrics.term.set(i.term);
      metrics.isLeader.set(i.role === 'LEADER' ? 1 : 0);
      metrics.readOnly.set(i.role === 'READ_ONLY' ? 1 : 0);
      kit.logger.info({ role: i.role, term: i.term, leaderId: i.leaderId, reason: i.reason }, 'role changed');
      if (i.role === 'READ_ONLY') kit.events.publish('read_only_entered', { term: i.term, reason: i.reason });
      if (i.role !== 'LEADER' && i.reason.startsWith('lease lost')) {
        kit.events.publish('leader_stepped_down', { term: i.term, reason: i.reason });
      }
    },
    electionStarted: (i) => {
      metrics.elections.inc();
      kit.events.publish('election_started', { term: i.term });
    },
    leaderElected: (i) => {
      metrics.electionDuration.observe(i.electionMs / 1000);
      metrics.term.set(i.term);
      kit.logger.info(i, 'leader elected');
      kit.events.publish('leader_elected', { ...i });
    },
    applied: (effect, asLeader) => {
      if (effect.kind === 'anomaly' || effect.kind === 'none' || !asLeader) return;
      if (effect.kind === 'event_created') return;
      const type =
        effect.kind === 'seat_sold'
          ? 'seat_sold'
          : effect.kind === 'lock_expired'
            ? 'lock_expired'
            : effect.kind === 'lock_acquired' || effect.kind === 'lock_renewed'
              ? 'lock_acquired'
              : 'lock_released';
      const tx = effect.tx;
      kit.events.publish(type, {
        txId: tx.txId,
        eventId: tx.eventId,
        seatIds: tx.seatIds,
        state: tx.state,
        fencingToken: tx.fencingToken,
        expiresAt: tx.expiresAt,
        action: effect.kind,
      });
    },
    invariantViolations: (v) => {
      metrics.invariantViolations.inc(v.length);
      kit.logger.error({ violations: v }, 'SEAT INVARIANT VIOLATION');
    },
    queueDepth: (d) => metrics.queueDepth.set(d),
    warn: (msg, ctx) => kit.logger.warn(ctx ?? {}, msg),
  };
}

/**
 * F2: réplica de seat-lock con elección Bully + quórum, log replicado, leases y fencing.
 * El rol lo determina el protocolo, nunca la configuración (§13.1).
 */
export async function buildSeatLock(config: SeatLockConfig): Promise<ServiceKit & { node: SeatLockNode }> {
  let node: SeatLockNode | null = null;
  const kit = createService({
    config,
    version: VERSION,
    role: () => node?.role ?? 'BOOTING',
    leaderId: () => (node?.leaderId != null ? String(node.leaderId) : null),
    httpTimeoutMs: config.RPC_TIMEOUT_MS,
  });
  const metrics = createSeatLockMetrics(kit.metrics.registry);
  const pool = await attachDatabase(kit, config.DATABASE_URL, [IDEMPOTENCY_MIGRATION, SEATLOCK_LOG_MIGRATION]);
  const peers = config.SEATLOCK_NODE_IDS.split(',')
    .map((s) => Number(s.trim()))
    .filter((id) => id !== Number(config.NODE_ID));
  node = new SeatLockNode(
    {
      nodeId: Number(config.NODE_ID),
      peers,
      quorum: config.QUORUM_SIZE,
      heartbeatIntervalMs: config.HEARTBEAT_INTERVAL_MS,
      heartbeatMisses: config.HEARTBEAT_MISSES_BEFORE_ELECTION,
      leaderLeaseMs: config.LEADER_LEASE_MS,
      electionTimeoutMinMs: config.ELECTION_TIMEOUT_MIN_MS,
      electionTimeoutMaxMs: config.ELECTION_TIMEOUT_MAX_MS,
      bullyPreempt: config.BULLY_PREEMPT,
      replicationTimeoutMs: config.REPLICATION_TIMEOUT_MS,
      rpcTimeoutMs: config.RPC_TIMEOUT_MS,
      queueMax: config.LOCK_QUEUE_MAX,
      maxBatch: config.LOCK_MAX_BATCH,
      defaultLockTtlMs: config.LOCK_TTL_MS,
      reaperIntervalMs: config.REAPER_INTERVAL_MS,
      invariantIntervalMs: config.INVARIANT_INTERVAL_MS,
    },
    kit.clock,
    kit.rng,
    new PgLogStore(pool),
    new HttpPeerTransport(kit.http, config.PEERS),
    observer(kit, metrics),
  );
  registerSeatLockRoutes(kit, config, node, metrics);
  await node.start();
  const started = node;
  const commitGauge = setInterval(() => metrics.commitLsn.set(started.commitLsn), 1000);
  kit.onShutdown(async () => {
    clearInterval(commitGauge);
    await started.stop();
  });
  kit.logger.info({ lastLsn: node.lastLsn(), commitLsn: node.commitLsn, term: node.term }, 'log recovered from disk');
  return Object.assign(kit, { node });
}
