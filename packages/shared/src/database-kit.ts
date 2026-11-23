import type pg from 'pg';
import { createPool, dbHealthCheck, migrate, waitForDatabase, type Migration } from './db.js';
import type { ServiceKit } from './service.js';

/**
 * Conecta un servicio a SU base (nunca a la de otro, §13.10): espera a Postgres, aplica
 * migraciones, registra el check de readiness y el cierre ordenado del pool.
 */
export async function attachDatabase(
  kit: ServiceKit,
  databaseUrl: string,
  migrations: Migration[],
  opts: { max?: number; warm?: number } = {},
): Promise<pg.Pool> {
  const pool = createPool(databaseUrl, opts.max ?? 10);
  pool.on('error', (err) => kit.logger.error({ err }, 'idle postgres client error'));
  await waitForDatabase(pool, kit.clock, kit.logger);
  const applied = await migrate(pool, migrations, kit.logger);
  // Pre-calentado (hallazgo F10): abrir N conexiones a la vez bajo carga (auth SCRAM en el Postgres
  // compartido) producía un pico de latencia ⇒ 504 en el edge ⇒ circuito abierto ⇒ ~12 % de
  // rechazos en los primeros segundos tras un arranque. Se abren ANTES de declararse listo.
  const warm = Math.min(opts.warm ?? 0, opts.max ?? 10);
  if (warm > 0) {
    const clients = await Promise.all(Array.from({ length: warm }, () => pool.connect()));
    for (const c of clients) c.release();
  }
  kit.logger.info({ applied: applied.length, total: migrations.length, warm }, 'database ready');
  kit.health.addReadyCheck('database', dbHealthCheck(pool));
  kit.onShutdown(() => pool.end());
  return pool;
}
