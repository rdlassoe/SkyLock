import { Counter, Gauge, Histogram, type Registry } from '@skylock/shared';

/** RF-CHAOS-02/03. */
export function createChaosMetrics(registry: Registry) {
  return {
    healed: new Counter({
      name: 'chaos_healed_total',
      help: 'Contenedores recreados por el self-heal',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
    experiments: new Counter({
      name: 'chaos_experiments_total',
      help: 'Experimentos ejecutados por veredicto',
      labelNames: ['scenario', 'verdict'] as const,
      registers: [registry],
    }),
    billingFailovers: new Counter({
      name: 'chaos_billing_failovers_total',
      help: 'Failovers de billing ejecutados por el controller',
      registers: [registry],
    }),
    billingFailoverSeconds: new Histogram({
      name: 'chaos_billing_failover_seconds',
      help: 'Desde el primer health check fallido hasta alias movido (RTO de billing)',
      buckets: [0.5, 1, 1.5, 2, 3, 4, 5, 8, 13],
      registers: [registry],
    }),
    projectContainers: new Gauge({
      name: 'chaos_project_containers',
      help: 'Contenedores del proyecto por estado (última lectura de topología)',
      labelNames: ['state'] as const,
      registers: [registry],
    }),
  };
}

export type ChaosMetrics = ReturnType<typeof createChaosMetrics>;
