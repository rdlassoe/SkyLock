import { baseConfigSchema, envBool, envInt, envUrl, envUrlList, loadConfig } from '@skylock/shared';
import { z } from 'zod';

/** Parámetros de ADR-0005 (2PC, recovery, timeouts asimétricos). */
export const bookingConfigSchema = baseConfigSchema
  .extend({
    DATABASE_URL: z.string().startsWith('postgres://'),
    SEATLOCK_URLS: envUrlList,
    PRICING_URLS: envUrlList,
    BILLING_URL: envUrl,
    PREPARE_TIMEOUT_MS: envInt(1500, 50, 60_000),
    COMMIT_TIMEOUT_MS: envInt(1000, 50, 60_000),
    RESERVATION_DEADLINE_MS: envInt(4000, 100, 120_000),
    RECOVERY_INTERVAL_MS: envInt(2000, 100, 600_000),
    LOCK_TTL_MS: envInt(10_000, 1000, 600_000),
    LOCK_RENEW_INTERVAL_MS: envInt(3000, 100, 600_000),
    QUORUM_MODE: z.enum(['all', 'majority_of_participants']).default('all'),
    PRICING_TIMEOUT_MS: envInt(300, 20, 10_000),
    PARTICIPANT_PROBE_MS: envInt(1000, 100, 60_000),
    DB_POOL_MAX: envInt(20, 1, 200),
    /**
     * F10 (táctica evaluada y RECHAZADA): escribir `tx_log` con synchronous_commit=off. A/B a 200 RPS
     * en caliente: p95 236 ms (sync) vs 263 ms (async) — sin ganancia medible, así que se mantiene
     * síncrono. Queda como interruptor para repetir el experimento.
     */
    PHASE_LOG_ASYNC_COMMIT: envBool(false),
  })
  .superRefine((c, ctx) => {
    if (c.QUORUM_MODE === 'majority_of_participants' && c.NODE_ENV === 'production') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['QUORUM_MODE'],
        message: 'majority_of_participants es experimental y está bloqueado en producción (ADR-0005 §1)',
      });
    }
    if (c.PREPARE_TIMEOUT_MS >= c.RESERVATION_DEADLINE_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PREPARE_TIMEOUT_MS'],
        message: 'debe ser < RESERVATION_DEADLINE_MS',
      });
    }
    if (c.LOCK_RENEW_INTERVAL_MS >= c.LOCK_TTL_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LOCK_RENEW_INTERVAL_MS'],
        message: 'debe ser < LOCK_TTL_MS',
      });
    }
  });

export type BookingConfig = z.infer<typeof bookingConfigSchema>;

export const loadBookingConfig = (env: NodeJS.ProcessEnv = process.env): BookingConfig =>
  loadConfig(bookingConfigSchema, env);
