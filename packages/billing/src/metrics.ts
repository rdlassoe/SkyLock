import { Counter, Gauge, Histogram, type Registry } from '@skylock/shared';

/** RF-BILL-09 + RF-BILL-05. */
export function createBillingMetrics(registry: Registry) {
  return {
    role: new Gauge({
      name: 'billing_role',
      help: '1 si el nodo es PRIMARY, 0 si es PASSIVE',
      labelNames: ['node'] as const,
      registers: [registry],
    }),
    failoverSeconds: new Histogram({
      name: 'billing_failover_seconds',
      help: 'Duración de los failovers observados por este nodo',
      buckets: [0.5, 1, 2, 3, 4, 5, 8, 13],
      registers: [registry],
    }),
    replicationLagLsn: new Gauge({
      name: 'billing_replication_lag_lsn',
      help: 'LSN del primario no confirmadas por el pasivo',
      registers: [registry],
    }),
    doubleChargePrevented: new Counter({
      name: 'billing_double_charge_prevented_total',
      help: 'Intentos de doble cobro bloqueados (idempotencia o epoch fencing)',
      registers: [registry],
    }),
    expiredHolds: new Counter({
      name: 'billing_expired_holds_total',
      help: 'Holds anulados por expiración',
      registers: [registry],
    }),
  };
}
