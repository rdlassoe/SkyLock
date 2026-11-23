import { baseConfigSchema, envBool, envInt, envPeerMap, envUrl, loadConfig } from '@skylock/shared';
import { z } from 'zod';

/** Parámetros de ADR-0003. Se validan desde F1 para que un .env mal escrito falle al arrancar. */
export const seatLockConfigSchema = baseConfigSchema
  .extend({
    SELF_URL: envUrl,
    PEERS: envPeerMap,
    /** URLs públicas de cada réplica (destino de los 307 hacia el líder). */
    CLUSTER_URLS: envPeerMap,
    DATABASE_URL: z.string().startsWith('postgres://'),
    SEATLOCK_NODE_IDS: z.string().default('1,2,3'),
    HEARTBEAT_INTERVAL_MS: envInt(200, 20, 10_000),
    HEARTBEAT_MISSES_BEFORE_ELECTION: envInt(5, 1, 20),
    /** 900 con 5 × 200 ms de sospecha (R-24: con 500 el lease se perdía bajo ráfaga). */
    LEADER_LEASE_MS: envInt(900, 50, 30_000),
    ELECTION_TIMEOUT_MIN_MS: envInt(300, 50, 30_000),
    ELECTION_TIMEOUT_MAX_MS: envInt(600, 50, 60_000),
    BULLY_PREEMPT: envBool(true),
    LOCK_TTL_MS: envInt(10_000, 1000, 600_000),
    LOCK_RENEW_INTERVAL_MS: envInt(3000, 100, 600_000),
    LOCK_QUEUE_MAX: envInt(500, 1, 100_000),
    QUORUM_SIZE: envInt(2, 1, 9),
    REPLICATION_MODE: z.enum(['sync', 'async']).default('sync'),
    REPLICATION_TIMEOUT_MS: envInt(1000, 50, 60_000),
    RPC_TIMEOUT_MS: envInt(400, 20, 60_000),
    LOCK_MAX_BATCH: envInt(200, 1, 10_000),
    REAPER_INTERVAL_MS: envInt(500, 50, 60_000),
    INVARIANT_INTERVAL_MS: envInt(2000, 100, 600_000),
    REDIRECT_MODE: z.enum(['redirect', 'forward']).default('redirect'),
    DATA_DIR: z.string().default('/data'),
  })
  .superRefine((c, ctx) => {
    if (c.ELECTION_TIMEOUT_MIN_MS > c.ELECTION_TIMEOUT_MAX_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ELECTION_TIMEOUT_MIN_MS'],
        message: 'debe ser ≤ ELECTION_TIMEOUT_MAX_MS',
      });
    }
    const suspicionMs = c.HEARTBEAT_INTERVAL_MS * c.HEARTBEAT_MISSES_BEFORE_ELECTION;
    // ADR-0003 §3: el líder debe degradarse antes de que la mayoría pueda sospechar de él.
    if (c.LEADER_LEASE_MS >= suspicionMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LEADER_LEASE_MS'],
        message: `debe ser < HEARTBEAT_INTERVAL_MS × HEARTBEAT_MISSES_BEFORE_ELECTION (${suspicionMs})`,
      });
    }
    const ids = c.SEATLOCK_NODE_IDS.split(',').map((s) => s.trim());
    if (!ids.includes(c.NODE_ID)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['NODE_ID'],
        message: `no está en SEATLOCK_NODE_IDS (${ids.join(',')})`,
      });
    }
    if (!ids.every((id) => id === c.NODE_ID || (c.PEERS[id] && c.CLUSTER_URLS[id]))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PEERS'],
        message: 'PEERS y CLUSTER_URLS deben cubrir todos los demás nodos',
      });
    }
    if (c.QUORUM_SIZE > ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['QUORUM_SIZE'], message: 'mayor que el número de nodos' });
    }
  });

export type SeatLockConfig = z.infer<typeof seatLockConfigSchema>;

export const loadSeatLockConfig = (env: NodeJS.ProcessEnv = process.env): SeatLockConfig =>
  loadConfig(seatLockConfigSchema, env);
