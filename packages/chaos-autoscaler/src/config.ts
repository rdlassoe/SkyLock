import { baseConfigSchema, envBool, envInt, envMap, envPeerMap, envUrl, envUrlList, loadConfig } from '@skylock/shared';
import { z } from 'zod';

const labelSelector = z.string().regex(/^[a-z0-9.\-/]+=[A-Za-z0-9._-]+$/, 'formato clave=valor');

/** Parámetros RF-CHAOS-01..07 y del failover-controller (ADR-0006/0007). */
export const chaosConfigSchema = baseConfigSchema.extend({
  DOCKER_SOCKET: z.string().default('/var/run/docker.sock'),
  COMPOSE_PROJECT: z.string().default('skylock'),
  PROJECT_LABEL: labelSelector.default('com.skylock.project=true'),
  TARGET_LABEL: labelSelector.default('com.skylock.chaos-target=true'),
  DATA_NETWORK: z.string().default('skylock-net'),
  ALIAS_NETWORK: z.string().default('skylock-alias-net'),
  TOXIPROXY_URL: envUrl,
  HEAL_INTERVAL_MS: envInt(3000, 100, 600_000),
  HEAL_GRACE_MS: envInt(15_000, 0, 600_000),
  FAILOVER_FAILURES: envInt(3, 1, 100),
  FAILOVER_CHECK_INTERVAL_MS: envInt(500, 50, 60_000),
  SEATLOCK_URLS: envUrlList,
  PRICING_URLS: envUrlList,
  BILLING_NODES: envPeerMap,
  /** nodeId → nombre de contenedor (para mover el alias). */
  BILLING_CONTAINERS: envMap.default('1=skylock-billing-primary,2=skylock-billing-passive'),
  BILLING_ALIAS: z.string().default('billing'),
  FAILOVER_ENABLED: envBool(true),
  FAILOVER_PROBE_TIMEOUT_MS: envInt(300, 50, 10_000),
  /** Firma los JWT de la carga sintética que el orquestador envía por el edge. */
  JWT_SECRET: z.string().min(32),
  HEAL_ENABLED: envBool(true),
  SEATLOCK_CONTAINERS: envMap.default('1=skylock-seatlock-1,2=skylock-seatlock-2,3=skylock-seatlock-3'),
  PRICING_CONTAINERS: envMap.default('1=skylock-pricing-1,2=skylock-pricing-2,3=skylock-pricing-3'),
  BOOKING_CONTAINER: z.string().default('skylock-booking'),
  BOOKING_URL: envUrl,
  EDGE_URL: envUrl,
  ARTIFACTS_DIR: z.string().default('/artifacts'),
});

export type ChaosConfig = z.infer<typeof chaosConfigSchema>;

export const loadChaosConfig = (env: NodeJS.ProcessEnv = process.env): ChaosConfig =>
  loadConfig(chaosConfigSchema, env);

/** Mapa `servicio de compose → URL base` derivado de la config (el hostname es el nombre del servicio). */
export function serviceUrlMap(c: ChaosConfig): Map<string, string> {
  const urls = [...c.SEATLOCK_URLS, ...c.PRICING_URLS, ...Object.values(c.BILLING_NODES), c.BOOKING_URL, c.EDGE_URL];
  return new Map(urls.map((u) => [new URL(u).hostname, u.replace(/\/$/, '')]));
}
