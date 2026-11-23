import { Counter, Histogram, type Registry } from '@skylock/shared';

/** RF-BOOK-10. */
export function createBookingMetrics(registry: Registry) {
  return {
    transactions: new Counter({
      name: 'booking_transactions_total',
      help: 'Transacciones por estado final',
      labelNames: ['state'] as const,
      registers: [registry],
    }),
    phaseDuration: new Histogram({
      name: 'booking_2pc_duration_seconds',
      help: 'Duración de cada fase del 2PC',
      labelNames: ['phase'] as const,
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 4],
      registers: [registry],
    }),
    indoubt: new Counter({
      name: 'booking_indoubt_total',
      help: 'Transacciones que pasaron a UNKNOWN',
      registers: [registry],
    }),
    compensations: new Counter({
      name: 'booking_compensations_total',
      help: 'Sagas de compensación ejecutadas',
      registers: [registry],
    }),
  };
}
