import { CIRCUIT_STATE_VALUE, createService, type ServiceKit } from '@skylock/shared';
import type { EdgeConfig } from './config.js';
import { Forwarder } from './domain/forwarder.js';
import { AdaptiveLimiter } from './domain/resilience.js';
import { clusterAggregate } from './infra/cluster.js';
import { SseAggregator } from './infra/sse-aggregator.js';
import { createEdgeMetrics } from './metrics.js';
import { registerPanelRoutes } from './panel-routes.js';
import { registerPublicRoutes } from './public-routes.js';
import { registerChaosProxy } from './routes.js';

export const VERSION = '0.6.0';

/**
 * F6: puerta de entrada con balanceo (p2c), retries con backoff + full jitter, retry budget,
 * circuit breaker por nodo, outlier ejection, reparto del deadline, rate limit, JWT y SSE agregado.
 */
export function buildEdge(config: EdgeConfig): ServiceKit & { forwarder: Forwarder } {
  const kit = createService({ config, version: VERSION, role: () => 'SINGLE', httpTimeoutMs: config.DEADLINE_READ_MS });
  const metrics = createEdgeMetrics(kit.metrics.registry);

  const fw = new Forwarder(
    {
      strategy: config.LB_STRATEGY,
      retryBaseMs: config.RETRY_BASE_MS,
      retryCapMs: config.RETRY_CAP_MS,
      maxAttempts: config.RETRY_MAX_ATTEMPTS,
      retryBudgetRatio: config.RETRY_BUDGET_RATIO,
      circuit: {
        failureThreshold: config.CB_FAILURE_THRESHOLD,
        failureRate: config.CB_FAILURE_RATE,
        windowMs: config.CB_WINDOW_MS,
        openMs: config.CB_OPEN_MS,
        halfOpenProbes: config.CB_HALF_OPEN_PROBES,
        minimumRequests: config.CB_MINIMUM_REQUESTS,
      },
      outlierFailures: config.OUTLIER_CONSECUTIVE_FAILURES,
      ejectionBaseMs: config.OUTLIER_BASE_EJECTION_MS,
      ejectionMaxMs: config.OUTLIER_MAX_EJECTION_MS,
    },
    kit.clock,
    kit.rng,
    {
      attempt: (group, node, outcome) => metrics.upstreamRequests.inc({ upstream: group, outcome }),
      retry: (route, reason) => kit.metrics.retriesTotal.inc({ route, reason }),
      circuitChanged: (group, node, from, to, stats) => {
        kit.metrics.circuitState.set({ upstream: group, node }, CIRCUIT_STATE_VALUE[to]);
        kit.logger.warn({ upstream: group, node, from, to, window: stats }, 'circuit state changed');
        kit.events.publish('circuit_state_changed', { upstream: group, node, from, to });
      },
      ejected: (group, node, ms, ejections) => {
        metrics.ejections.inc({ upstream: group, node });
        kit.logger.warn({ upstream: group, node, ms, ejections }, 'upstream node ejected');
        kit.events.publish('node_ejected', { upstream: group, node, forMs: ms, ejections });
      },
    },
  );
  fw.addGroup('booking', { '1': config.UPSTREAM_BOOKING });
  fw.addGroup('seat-lock', config.UPSTREAM_SEATLOCK);
  fw.addGroup('pricing', config.UPSTREAM_PRICING);
  fw.addGroup('billing', { alias: config.UPSTREAM_BILLING });
  for (const g of fw.groups.values())
    for (const n of g) kit.metrics.circuitState.set({ upstream: n.group, node: n.id }, 0);

  kit.health.addReadyCheck('booking', async () => {
    const n = fw.nodes('booking')[0];
    return { ok: n?.ready !== false, detail: n?.ready === null ? 'not probed yet' : n?.ready ? 'ready' : 'not ready' };
  });

  // R-23: control de admisión adaptativo de las reservas (null = desactivado, A/B con ADMISSION_ENABLED).
  const admission = config.ADMISSION_ENABLED
    ? new AdaptiveLimiter(
        {
          initial: config.ADMISSION_INITIAL,
          min: config.ADMISSION_MIN,
          max: config.ADMISSION_MAX,
          targetMs: config.ADMISSION_TARGET_MS,
          decrease: config.ADMISSION_DECREASE,
          cooldownMs: config.ADMISSION_COOLDOWN_MS,
          recoverAfterMs: config.ADMISSION_RECOVER_MS,
          alpha: 0.1,
        },
        kit.clock,
      )
    : null;

  registerPublicRoutes(kit, config, fw, metrics, admission);
  registerChaosProxy(kit, config, metrics);
  registerPanelRoutes(kit, config, fw, admission);
  kit.app.get('/v1/cluster', async () => clusterAggregate(kit.http, config, fw, kit.clock.now()));

  // RF-EDGE-09: health checks activos (y detección del líder de seat-lock) cada HEALTH_CHECK_INTERVAL_MS.
  let running = true;
  const probeAll = async () => {
    await Promise.all(
      [...fw.groups.values()].flat().map(async (n) => {
        try {
          const path = n.group === 'seat-lock' ? '/v1/cluster/state' : '/health/ready';
          const r = await kit.http.request<{ role?: string }>({
            method: 'GET',
            url: `${n.url}${path}`,
            timeoutMs: 500,
          });
          if (n.group === 'seat-lock') n.isLeader = r.body.role === 'LEADER';
          fw.recordHealth(n, r.status === 200);
        } catch {
          fw.recordHealth(n, false); // timeout o transporte: sonda fallida
        }
      }),
    );
    metrics.retryBudgetTokens.set(fw.budget.available());
  };
  const probeLoop = (async () => {
    while (running) {
      await probeAll().catch((err: unknown) => kit.logger.warn({ err }, 'health probe round failed'));
      await kit.clock.sleep(config.HEALTH_CHECK_INTERVAL_MS);
    }
  })();

  const sse = new SseAggregator(config.STREAM_SOURCES, kit.events, kit.clock, kit.logger);
  kit.app.addHook('onListen', async () => sse.start());
  kit.onShutdown(async () => {
    running = false;
    sse.stop();
    await Promise.race([probeLoop, kit.clock.sleep(config.HEALTH_CHECK_INTERVAL_MS + 500)]);
  });
  return Object.assign(kit, { forwarder: fw });
}
