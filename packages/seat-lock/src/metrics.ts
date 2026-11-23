import { Counter, Gauge, Histogram, type Registry } from '@skylock/shared';

/** Métricas de dominio de seat-lock (RF-SEAT-09, ADR-0003). */
export function createSeatLockMetrics(registry: Registry) {
  return {
    invariantViolations: new Counter({
      name: 'skylock_seat_invariant_violations_total',
      help: 'Violaciones detectadas de las invariantes de asientos (debe ser 0 siempre)',
      registers: [registry],
    }),
    term: new Gauge({ name: 'seatlock_term', help: 'Term actual del nodo', registers: [registry] }),
    isLeader: new Gauge({ name: 'seatlock_is_leader', help: '1 si el nodo es líder activo', registers: [registry] }),
    readOnly: new Gauge({
      name: 'seatlock_read_only',
      help: '1 si el nodo está en READ_ONLY (sin quórum)',
      registers: [registry],
    }),
    elections: new Counter({
      name: 'seatlock_elections_total',
      help: 'Elecciones iniciadas por este nodo',
      registers: [registry],
    }),
    electionDuration: new Histogram({
      name: 'seatlock_election_duration_seconds',
      help: 'Desde el inicio de la elección hasta liderar (solo el ganador)',
      buckets: [0.1, 0.25, 0.5, 1, 2, 3, 5, 8],
      registers: [registry],
    }),
    bullyMessages: new Counter({
      name: 'seatlock_bully_messages_total',
      help: 'Mensajes del protocolo Bully por tipo',
      labelNames: ['type'] as const,
      registers: [registry],
    }),
    commitLsn: new Gauge({
      name: 'seatlock_commit_lsn',
      help: 'Última LSN confirmada por mayoría',
      registers: [registry],
    }),
    queueDepth: new Gauge({
      name: 'seatlock_queue_depth',
      help: 'Comandos en cola en el líder',
      registers: [registry],
    }),
    lockOutcomes: new Counter({
      name: 'seatlock_lock_requests_total',
      help: 'Resultados de POST /v1/locks',
      labelNames: ['outcome'] as const,
      registers: [registry],
    }),
  };
}

export type SeatLockMetrics = ReturnType<typeof createSeatLockMetrics>;
