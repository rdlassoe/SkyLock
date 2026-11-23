import { Counter, Gauge, type Registry } from '@skylock/shared';

/** Métricas de dominio del gossip (RF-PRICE-03, tradeoff T5). */
export function createPricingMetrics(registry: Registry) {
  return {
    gossipRounds: new Counter({
      name: 'gossip_rounds_total',
      help: 'Rondas de gossip iniciadas',
      registers: [registry],
    }),
    gossipBytes: new Counter({
      name: 'gossip_bytes_total',
      help: 'Bytes de gossip enviados/recibidos',
      labelNames: ['direction'] as const,
      registers: [registry],
    }),
    gossipRejectedFuture: new Counter({
      name: 'gossip_rejected_future_total',
      help: 'Registros rechazados por updatedAt en el futuro (skew)',
      registers: [registry],
    }),
    converged: new Gauge({
      name: 'pricing_converged',
      help: '1 si el digest coincide con todos los peers alcanzables',
      registers: [registry],
    }),
  };
}
