import {
  baseConfigSchema,
  envBool,
  envInt,
  envNumber,
  envPeerMap,
  envUrl,
  envUrlList,
  loadConfig,
} from '@skylock/shared';
import { z } from 'zod';

/** Parámetros RF-EDGE-01..10. */
export const edgeConfigSchema = baseConfigSchema
  .extend({
    JWT_SECRET: z.string().min(32, 'JWT_SECRET debe tener al menos 32 caracteres'),
    LB_STRATEGY: z.enum(['round_robin', 'least_connections', 'p2c']).default('p2c'),
    UPSTREAM_BOOKING: envUrl,
    UPSTREAM_SEATLOCK: envPeerMap,
    UPSTREAM_PRICING: envPeerMap,
    UPSTREAM_BILLING: envUrl,
    UPSTREAM_CHAOS: envUrl,
    STREAM_SOURCES: envUrlList,
    RETRY_BASE_MS: envInt(100, 1, 60_000),
    RETRY_CAP_MS: envInt(2000, 1, 120_000),
    RETRY_MAX_ATTEMPTS: envInt(3, 1, 10),
    /** 0.5 y no 0.1: con 0.1 RNF-08 es inalcanzable (ADR-0008 §1). Cota de amplificación ≈ 1 + ratio. */
    RETRY_BUDGET_RATIO: envNumber(0.5, 0, 1),
    CB_FAILURE_THRESHOLD: envInt(5, 1, 1000),
    CB_WINDOW_MS: envInt(10_000, 100, 600_000),
    CB_HALF_OPEN_PROBES: envInt(1, 1, 100),
    /** Además del conteo, tasa mínima de fallos para abrir (ADR-0008 §2). */
    CB_FAILURE_RATE: envNumber(0.7, 0, 1),
    /** 2500 y no 5000: la recuperación tras un corte breve es ≈ corte + CB_OPEN_MS (ADR-0008, CH-04). */
    CB_OPEN_MS: envInt(2500, 100, 600_000),
    /**
     * Volumen mínimo en la ventana antes de evaluar la tasa. 50 y no 20 (hallazgo F9, R-15): con 30 %
     * de errores reales, 20 intentos cruzan el 50 % por azar en ≈ 6 % de las ráfagas (simulación) y
     * ~1 de cada 4 corridas F6 abría el circuito; con 50, ≈ 0.3 % (ADR-0008 §2).
     */
    CB_MINIMUM_REQUESTS: envInt(50, 1, 100_000),
    UPSTREAM_BILLING_NODES: envPeerMap,
    AUTH_REQUIRED: envBool(true),
    /** Habilita POST /v1/auth/demo-token para el panel (solo laboratorio). */
    DEMO_TOKENS_ENABLED: envBool(false),
    /** Límite por IP: alto en el laboratorio porque toda la carga sale de una sola IP (ADR-0008 §3). */
    RATE_LIMIT_IP_RPS: envNumber(1000, 0.1, 1_000_000),
    RATE_LIMIT_IP_BURST: envInt(2000, 1, 10_000_000),
    PRICING_CACHE_MAX_AGE_MS: envInt(60_000, 0, 3_600_000),
    OUTLIER_CONSECUTIVE_FAILURES: envInt(3, 1, 100),
    OUTLIER_BASE_EJECTION_MS: envInt(30_000, 100, 3_600_000),
    OUTLIER_MAX_EJECTION_MS: envInt(300_000, 100, 3_600_000),
    HEALTH_CHECK_INTERVAL_MS: envInt(2000, 100, 600_000),
    DEADLINE_RESERVATION_MS: envInt(4000, 100, 120_000),
    DEADLINE_READ_MS: envInt(800, 50, 60_000),
    CHAOS_PROXY_TIMEOUT_MS: envInt(10_000, 100, 120_000),
    /**
     * Control de admisión adaptativo de POST /v1/reservations (R-23, ADR-0010). Objetivo 300 ms:
     * por debajo del RNF-02 (p95 < 400 ms) para dejar margen a la cola.
     */
    ADMISSION_ENABLED: envBool(true),
    ADMISSION_INITIAL: envInt(200, 1, 10_000),
    ADMISSION_MIN: envInt(8, 1, 10_000),
    ADMISSION_MAX: envInt(250, 1, 100_000),
    ADMISSION_TARGET_MS: envInt(300, 10, 60_000),
    ADMISSION_DECREASE: envNumber(0.8, 0.1, 0.99),
    ADMISSION_COOLDOWN_MS: envInt(200, 0, 60_000),
    ADMISSION_RECOVER_MS: envInt(5000, 0, 600_000),
    RATE_LIMIT_RPS: envNumber(20, 0.1, 100_000),
    RATE_LIMIT_BURST: envInt(40, 1, 1_000_000),
  })
  .superRefine((c, ctx) => {
    if (c.RETRY_BASE_MS > c.RETRY_CAP_MS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['RETRY_BASE_MS'], message: 'debe ser ≤ RETRY_CAP_MS' });
    }
    if (c.OUTLIER_BASE_EJECTION_MS > c.OUTLIER_MAX_EJECTION_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OUTLIER_BASE_EJECTION_MS'],
        message: 'debe ser ≤ OUTLIER_MAX_EJECTION_MS',
      });
    }
  });

export type EdgeConfig = z.infer<typeof edgeConfigSchema>;

export const loadEdgeConfig = (env: NodeJS.ProcessEnv = process.env): EdgeConfig => loadConfig(edgeConfigSchema, env);
