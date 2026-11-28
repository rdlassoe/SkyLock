import { ProblemError, signJwt, type ServiceKit } from '@skylock/shared';
import { randomUUID } from 'node:crypto';
import type { EdgeConfig } from './config.js';
import type { Forwarder } from './domain/forwarder.js';
import type { AdaptiveLimiter } from './domain/resilience.js';

interface MetricJson {
  name: string;
  type: string;
  values: { value: number; labels: Record<string, string | number>; metricName?: string }[];
}

/** Cuantil aproximado desde los buckets acumulados de un histograma Prometheus. */
export function quantileFromBuckets(buckets: { le: number; count: number }[], q: number): number | null {
  const sorted = [...buckets].sort((a, b) => a.le - b.le);
  const total = sorted[sorted.length - 1]?.count ?? 0;
  if (total === 0) return null;
  const target = q * total;
  let prevLe = 0;
  let prevCount = 0;
  for (const b of sorted) {
    if (b.count >= target) {
      if (!Number.isFinite(b.le)) return prevLe; // cae en +Inf: se informa el último límite finito
      const inBucket = b.count - prevCount;
      const frac = inBucket > 0 ? (target - prevCount) / inBucket : 0;
      return prevLe + (b.le - prevLe) * frac; // interpolación lineal (como histogram_quantile)
    }
    prevLe = b.le;
    prevCount = b.count;
  }
  return prevLe;
}

/**
 * Endpoints de apoyo al panel de operaciones (F8). Todo sale de datos reales:
 * el registro de métricas del propio edge y las APIs de auditoría de los servicios.
 */
export function registerPanelRoutes(
  kit: ServiceKit,
  config: EdgeConfig,
  fw: Forwarder,
  admission: AdaptiveLimiter | null = null,
): void {
  const { app } = kit;

  app.get('/v1/metrics/summary', async () => {
    const metrics = (await kit.metrics.registry.getMetricsAsJSON()) as unknown as MetricJson[];
    const byName = new Map(metrics.map((m) => [m.name, m]));
    const routeStats = (method: string, route: string) => {
      const h = byName.get('http_request_duration_seconds');
      const buckets = new Map<number, number>();
      let count = 0;
      let errors = 0;
      for (const v of h?.values ?? []) {
        if (v.labels.method !== method || v.labels.route !== route) continue;
        if (v.metricName?.endsWith('_bucket')) {
          const le = v.labels.le === '+Inf' ? Number.POSITIVE_INFINITY : Number(v.labels.le);
          buckets.set(le, (buckets.get(le) ?? 0) + v.value);
        } else if (v.metricName?.endsWith('_count')) {
          count += v.value;
          if (Number(v.labels.status) >= 500) errors += v.value;
        }
      }
      const bl = [...buckets].map(([le, c]) => ({ le, count: c }));
      const ms = (q: number) => {
        const s = quantileFromBuckets(bl, q);
        return s === null ? null : Math.round(s * 1000);
      };
      return { count, errors5xx: errors, p50Ms: ms(0.5), p95Ms: ms(0.95), p99Ms: ms(0.99) };
    };
    const sum = (name: string, pred: (l: Record<string, string | number>) => boolean = () => true) =>
      (byName.get(name)?.values ?? []).filter((v) => pred(v.labels)).reduce((s, v) => s + v.value, 0);
    const audits = await Promise.all(
      Object.values(config.UPSTREAM_SEATLOCK).map((u) =>
        kit.http
          .request<{ violations: number }>({ method: 'GET', url: `${u}/v1/audit/invariants`, timeoutMs: 400 })
          .then(
            (r) => (r.status === 200 ? r.body.violations : null),
            () => null,
          ),
      ),
    );
    const booking = await kit.http
      .request<{
        byState: Record<string, number>;
      }>({ method: 'GET', url: `${config.UPSTREAM_BOOKING}/v1/audit/summary`, timeoutMs: 400 })
      .then(
        (r) => (r.status === 200 ? r.body : null),
        () => null,
      );
    return {
      ts: kit.clock.now(),
      reservations: routeStats('POST', '/v1/reservations'),
      seatsRead: routeStats('GET', '/v1/events/:eventId/seats'),
      pricingRead: routeStats('GET', '/v1/events/:eventId/pricing'),
      retries: sum('retries_total'),
      retriesBudgetExhausted: sum('retries_total', (l) => l.reason === 'budget_exhausted'),
      upstreamAttempts: sum('edge_upstream_requests_total'),
      clientRequests: sum('edge_client_requests_total'),
      rateLimited: sum('edge_rate_limited_total'),
      staleServed: sum('edge_stale_served_total'),
      circuitsOpen: fw.snapshot().filter((n) => n.circuit !== 'closed').length,
      ejected: fw.snapshot().filter((n) => n.ejected).length,
      retryBudgetTokens: Math.round(fw.budget.available() * 100) / 100,
      invariantViolations: audits.every((a) => a === null) ? null : audits.reduce<number>((s, a) => s + (a ?? 0), 0),
      bookingIndoubt: booking ? (booking.byState.UNKNOWN ?? 0) : null,
      bookingByState: booking?.byState ?? null,
      admission: admission ? { ...admission.snapshot(), enabled: true } : { enabled: false },
    };
  });

  /**
   * Token de un usuario demo para reservar desde el panel (el navegador no puede tener JWT_SECRET).
   * Solo si DEMO_TOKENS_ENABLED=true; caduca en 1 h. Riesgo aceptado en el laboratorio (ADR-0008 §4).
   */
  app.post('/v1/auth/demo-token', async () => {
    if (!config.DEMO_TOKENS_ENABLED)
      throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: 'Demo tokens disabled' });
    const sub = `panel-${randomUUID().slice(0, 8)}`;
    return {
      token: signJwt({ sub, demo: true }, config.JWT_SECRET, Math.floor(kit.clock.now() / 1000), 3600),
      sub,
      expiresInS: 3600,
    };
  });
}
