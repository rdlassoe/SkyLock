import { baseConfigSchema, envInt, envNumber, envPeerMap, envUrlList, loadConfig } from '@skylock/shared';
import { z } from 'zod';

/** Parámetros de ADR-0004 (gossip push-pull, LWW, fórmula de precio). */
export const pricingConfigSchema = baseConfigSchema.extend({
  PEERS: envPeerMap,
  DATABASE_URL: z.string().startsWith('postgres://'),
  GOSSIP_INTERVAL_MS: envInt(500, 50, 60_000),
  GOSSIP_FANOUT: envInt(2, 1, 16),
  GOSSIP_JITTER: envNumber(0.2, 0, 0.9),
  DEMAND_WINDOW_MS: envInt(60_000, 1000, 3_600_000),
  SURGE_ALPHA: envNumber(0.5, 0, 10),
  SURGE_BETA: envNumber(0.3, 0, 10),
  SURGE_CAP: envNumber(2.5, 1, 20),
  MAX_CLOCK_SKEW_MS: envInt(2000, 0, 60_000),
  OCCUPANCY_SOURCE_URLS: envUrlList,
  OCCUPANCY_POLL_MS: envInt(2000, 100, 600_000),
  DEMAND_BUCKET_MS: envInt(5000, 100, 600_000),
  /** Normalizador de demanda si aún no se conoce la capacidad de la zona. */
  DEMAND_NORMALIZER: envInt(100, 1, 1_000_000),
  SNAPSHOT_INTERVAL_MS: envInt(1000, 100, 600_000),
  RPC_TIMEOUT_MS: envInt(400, 20, 60_000),
  /** 0 ⇒ 3 × GOSSIP_INTERVAL_MS. */
  STALE_AFTER_MS: envInt(0, 0, 600_000),
});

export type PricingConfig = z.infer<typeof pricingConfigSchema>;

export const loadPricingConfig = (env: NodeJS.ProcessEnv = process.env): PricingConfig =>
  loadConfig(pricingConfigSchema, env);
