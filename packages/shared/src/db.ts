import pg from 'pg';
import type { Clock } from './clock.js';
import type { HealthCheck } from './health.js';
import type { Logger } from './logger.js';

export interface Migration {
  id: string;
  sql: string;
}

/**
 * `asyncCommit`: las conexiones usan `synchronous_commit=off` (sin fsync por commit). SOLO para datos
 * cuya pérdida en un crash de Postgres sea aceptable (diagnóstico), nunca para estado/decisiones.
 */
export function createPool(connectionString: string, max = 10, opts: { asyncCommit?: boolean } = {}): pg.Pool {
  return new pg.Pool({
    connectionString,
    max,
    ...(opts.asyncCommit ? { options: '-c synchronous_commit=off' } : {}),
    connectionTimeoutMillis: 2000,
    // 0 = no cerrar conexiones ociosas: con 30 s, una ráfaga tras un rato sin tráfico volvía a pagar
    // el coste de abrirlas todas a la vez (mismo pico que en frío, hallazgo F10).
    idleTimeoutMillis: 0,
    query_timeout: 5000,
    statement_timeout: 5000,
    application_name: process.env.SERVICE_NAME ?? 'skylock',
  });
}

/**
 * Aplica migraciones pendientes en orden, cada una en su transacción, bajo un advisory
 * lock (dos procesos del mismo nodo nunca migran a la vez).
 */
export async function migrate(pool: pg.Pool, migrations: Migration[], logger: Logger): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const done = new Set(
      (await client.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id),
    );
    for (const m of migrations) {
      if (done.has(m.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
        await client.query('COMMIT');
        applied.push(m.id);
        logger.info({ migration: m.id }, 'migration applied');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch((err: unknown) => {
      logger.warn({ err }, 'advisory unlock failed (released when the connection closes)');
    });
    client.release();
  }
  return applied;
}

/** Espera a que la BD acepte conexiones (backoff simple acotado) — solo durante el arranque. */
export async function waitForDatabase(pool: pg.Pool, clock: Clock, logger: Logger, maxWaitMs = 30_000): Promise<void> {
  const start = clock.monotonicMs();
  for (let attempt = 0; ; attempt++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (clock.monotonicMs() - start > maxWaitMs) throw err;
      const delay = Math.min(2000, 100 * 2 ** attempt);
      logger.warn({ err: (err as Error).message, attempt, delay }, 'database not ready, retrying');
      await clock.sleep(delay);
    }
  }
}

export function dbHealthCheck(pool: pg.Pool): HealthCheck {
  return async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  };
}
