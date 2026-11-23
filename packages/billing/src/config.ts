import { baseConfigSchema, envBool, envInt, envUrl, loadConfig } from '@skylock/shared';
import { z } from 'zod';

/** Parámetros de ADR-0006 (activo-pasivo, WAL síncrono, epochs). */
export const billingConfigSchema = baseConfigSchema.extend({
  INITIAL_ROLE: z.enum(['PRIMARY', 'PASSIVE']),
  PEER_URL: envUrl,
  DATABASE_URL: z.string().startsWith('postgres://'),
  BILLING_LATENCY_MS: envInt(50, 0, 30_000),
  HOLD_TTL_MS: envInt(30_000, 1000, 3_600_000),
  SYNC_REPLICATION: envBool(true),
  REPLICATION_TIMEOUT_MS: envInt(500, 50, 30_000),
  BILLING_HEARTBEAT_MS: envInt(500, 50, 60_000),
  HOLD_REAPER_INTERVAL_MS: envInt(1000, 100, 600_000),
  WRITE_BATCH_MAX: envInt(200, 1, 10_000),
  DATA_DIR: z.string().default('/data'),
});

export type BillingConfig = z.infer<typeof billingConfigSchema>;

export const loadBillingConfig = (env: NodeJS.ProcessEnv = process.env): BillingConfig =>
  loadConfig(billingConfigSchema, env);
