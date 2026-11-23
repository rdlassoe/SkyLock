import { IDEMPOTENCY_MIGRATION, attachDatabase, createPool, createService, type ServiceKit } from '@skylock/shared';
import type { BookingConfig } from './config.js';
import { Coordinator } from './domain/coordinator.js';
import { TERMINAL } from './domain/ports.js';
import { BOOKING_TX_MIGRATION, PgTxRepository } from './infra/pg-repo.js';
import { HttpBilling, HttpPricing, HttpSeatLock } from './infra/participants.js';
import { createBookingMetrics } from './metrics.js';
import { registerBookingRoutes } from './routes.js';

export const VERSION = '0.5.0';

/** F5: coordinador 2PC con WAL, recovery daemon y compensación (ADR-0005). */
export async function buildBooking(config: BookingConfig): Promise<ServiceKit & { coordinator: Coordinator }> {
  const kit = createService({
    config,
    version: VERSION,
    role: () => 'SINGLE',
    httpTimeoutMs: config.PREPARE_TIMEOUT_MS,
  });
  const metrics = createBookingMetrics(kit.metrics.registry);
  const pool = await attachDatabase(kit, config.DATABASE_URL, [IDEMPOTENCY_MIGRATION, BOOKING_TX_MIGRATION], {
    max: config.DB_POOL_MAX,
    warm: config.DB_POOL_MAX,
  });
  // Experimento F10: log de fases sin fsync. Sin ganancia medible (ver PHASE_LOG_ASYNC_COMMIT): desactivado.
  const logPool = config.PHASE_LOG_ASYNC_COMMIT ? createPool(config.DATABASE_URL, 5, { asyncCommit: true }) : pool;
  if (logPool !== pool) kit.onShutdown(() => logPool.end());
  const repo = new PgTxRepository(pool, logPool);
  const seat = new HttpSeatLock(kit.http, config.SEATLOCK_URLS, kit.logger);
  const billing = new HttpBilling(kit.http, config.BILLING_URL);
  const pricing = new HttpPricing(kit.http, config.PRICING_URLS, () => kit.clock.now());

  const coordinator = new Coordinator(
    {
      prepareTimeoutMs: config.PREPARE_TIMEOUT_MS,
      commitTimeoutMs: config.COMMIT_TIMEOUT_MS,
      reservationDeadlineMs: config.RESERVATION_DEADLINE_MS,
      lockTtlMs: config.LOCK_TTL_MS,
      pricingTimeoutMs: config.PRICING_TIMEOUT_MS,
      recoveryAfterMs: 2 * config.PREPARE_TIMEOUT_MS,
      quorumMode: config.QUORUM_MODE,
    },
    kit.clock,
    repo,
    seat,
    billing,
    pricing,
    {
      transition: (tx, from) => {
        if (TERMINAL.has(tx.state)) {
          metrics.transactions.inc({ state: tx.state });
          metrics.phaseDuration.observe({ phase: 'total' }, (kit.clock.now() - tx.createdAt) / 1000);
        }
        kit.events.publish(
          'tx_phase',
          {
            txId: tx.id,
            from,
            state: tx.state,
            decision: tx.decision,
            reason: tx.reason,
            eventId: tx.eventId,
            seatIds: tx.seatIds,
          },
          tx.traceId || undefined,
        );
      },
      phase: (e) => {
        if (e.durationMs !== null)
          metrics.phaseDuration.observe({ phase: `${e.phase}:${e.participant}` }, e.durationMs / 1000);
      },
      indoubt: (tx) => {
        metrics.indoubt.inc();
        kit.logger.error({ txId: tx.id, reason: tx.reason }, 'transaction in doubt');
      },
      compensation: (tx) => {
        metrics.compensations.inc();
        kit.logger.warn({ txId: tx.id, reason: tx.reason }, 'saga compensation started');
      },
    },
  );

  // Readiness de participantes (RF-BOOK-09) y ready check propio.
  await Promise.all([seat.refresh(), billing.refresh()]);
  kit.health.addReadyCheck('seat-lock', async () => ({
    ok: seat.ready(),
    detail: seat.ready() ? 'leader known' : 'no leader',
  }));
  kit.health.addReadyCheck('billing', async () => ({
    ok: billing.ready(),
    detail: billing.ready() ? 'primary reachable' : 'no primary',
  }));

  registerBookingRoutes(kit, coordinator, repo);

  let running = true;
  const loop = async (everyMs: number, fn: () => Promise<unknown>, what: string) => {
    while (running) {
      await kit.clock.sleep(everyMs);
      if (!running) return;
      try {
        await fn();
      } catch (err) {
        kit.logger.warn({ err: (err as Error).message }, `${what} failed`);
      }
    }
  };
  const loops = [
    loop(config.PARTICIPANT_PROBE_MS, () => Promise.all([seat.refresh(), billing.refresh()]), 'participant probe'),
    // RF-BOOK-03: al arrancar también se ejecuta (tras un crash, lo pendiente se re-conduce en ≤ 1 intervalo).
    loop(
      config.RECOVERY_INTERVAL_MS,
      async () => {
        const r = await coordinator.recoverOnce();
        if (r.scanned > 0) kit.logger.info(r, 'recovery pass');
      },
      'recovery',
    ),
  ];
  kit.onShutdown(async () => {
    running = false;
    await Promise.race([Promise.all(loops), kit.clock.sleep(config.RECOVERY_INTERVAL_MS + 500)]);
  });
  return Object.assign(kit, { coordinator });
}
