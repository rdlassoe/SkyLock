import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

// Los servicios declaran sus métricas de dominio con estas clases (una sola copia de prom-client).
export { Counter, Gauge, Histogram, Registry };

/** Métricas mínimas obligatorias por servicio (§5.4). Las de dominio se registran en `registry`. */
export interface ServiceMetrics {
  registry: Registry;
  httpRequestsTotal: Counter<'method' | 'route' | 'status'>;
  httpRequestDuration: Histogram<'method' | 'route' | 'status'>;
  errorsTotal: Counter<'code'>;
  retriesTotal: Counter<'route' | 'reason'>;
  circuitState: Gauge<'upstream' | 'node'>;
}

/** Valores de `circuit_state`: 0 = closed, 1 = half_open, 2 = open. */
export const CIRCUIT_STATE_VALUE = { closed: 0, half_open: 1, open: 2 } as const;

export function createMetrics(service: string, nodeId: string, collectDefaults = true): ServiceMetrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service, node: nodeId });
  if (collectDefaults) collectDefaultMetrics({ register: registry });
  return {
    registry,
    httpRequestsTotal: new Counter({
      name: 'http_requests_total',
      help: 'Peticiones HTTP atendidas',
      labelNames: ['method', 'route', 'status'] as const,
      registers: [registry],
    }),
    httpRequestDuration: new Histogram({
      name: 'http_request_duration_seconds',
      help: 'Latencia de peticiones HTTP',
      labelNames: ['method', 'route', 'status'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.4, 0.5, 0.8, 1, 1.5, 2.5, 5],
      registers: [registry],
    }),
    errorsTotal: new Counter({
      name: 'errors_total',
      help: 'Errores devueltos por código de problema',
      labelNames: ['code'] as const,
      registers: [registry],
    }),
    retriesTotal: new Counter({
      name: 'retries_total',
      help: 'Reintentos realizados hacia dependencias',
      labelNames: ['route', 'reason'] as const,
      registers: [registry],
    }),
    circuitState: new Gauge({
      name: 'circuit_state',
      help: 'Estado del circuit breaker (0 closed, 1 half_open, 2 open)',
      labelNames: ['upstream', 'node'] as const,
      registers: [registry],
    }),
  };
}
