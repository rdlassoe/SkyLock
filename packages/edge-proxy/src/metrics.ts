import { Counter, Gauge, type Registry } from '@skylock/shared';

/** Métricas propias del borde (RF-EDGE-03/07, RNF-08). */
export function createEdgeMetrics(registry: Registry) {
  return {
    retryBudgetTokens: new Gauge({
      name: 'edge_retry_budget_tokens',
      help: 'Tokens disponibles del retry budget',
      registers: [registry],
    }),
    rateLimited: new Counter({
      name: 'edge_rate_limited_total',
      help: 'Peticiones rechazadas por rate limit',
      labelNames: ['key_type'] as const,
      registers: [registry],
    }),
    admissionRejected: new Counter({
      name: 'edge_admission_rejected_total',
      help: 'Reservas rechazadas por el control de admisión (503 BACKPRESSURE, R-23)',
      registers: [registry],
    }),
    admissionLimit: new Gauge({
      name: 'edge_admission_limit',
      help: 'Límite de concurrencia adaptativo actual de reservas',
      registers: [registry],
    }),
    clientRequests: new Counter({
      name: 'edge_client_requests_total',
      help: 'Peticiones de cliente reenviadas (denominador de la amplificación)',
      labelNames: ['upstream'] as const,
      registers: [registry],
    }),
    ejections: new Counter({
      name: 'edge_ejections_total',
      help: 'Expulsiones de nodos por health checks (outlier ejection)',
      labelNames: ['upstream', 'node'] as const,
      registers: [registry],
    }),
    staleServed: new Counter({
      name: 'edge_stale_served_total',
      help: 'Respuestas servidas desde la caché del edge por indisponibilidad del upstream',
      labelNames: ['upstream'] as const,
      registers: [registry],
    }),
    upstreamRequests: new Counter({
      name: 'edge_upstream_requests_total',
      help: 'Intentos enviados a upstreams (para medir amplificación)',
      labelNames: ['upstream', 'outcome'] as const,
      registers: [registry],
    }),
  };
}

export type EdgeMetrics = ReturnType<typeof createEdgeMetrics>;
