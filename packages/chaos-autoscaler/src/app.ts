import { createService, parseOrThrow, registerSseRoute, requireChaosToken, type ServiceKit } from '@skylock/shared';
import { z } from 'zod';
import { HttpBillingProbe } from './billing-probe.js';
import { FaultClient, HttpProbes, LoadGenerator, ToxiproxyClient } from './clients.js';
import type { ChaosConfig } from './config.js';
import { FailoverController } from './failover.js';
import { SelfHealer } from './heal.js';
import { DockerodePort, type DockerOps, type DockerPort } from './infra.js';
import { createChaosMetrics } from './metrics.js';
import { registerTopologyRoutes } from './routes.js';
import { ExperimentRunner, type ScenarioId, type Topo } from './runner.js';
import { buildScenarios } from './scenarios.js';

export const VERSION = '0.7.0';

const runBody = z.object({
  scenario: z.enum(['CH-01', 'CH-02', 'CH-03', 'CH-04', 'CH-05', 'CH-06', 'CH-07', 'CH-08', 'CH-09', 'CH-10', 'CH-11']),
  params: z.record(z.unknown()).default({}),
});
const expParams = z.object({ experimentId: z.string().uuid() });

function indexed(
  urls: string[],
  containers: Record<string, string>,
): Record<string, { url: string; container: string }> {
  return Object.fromEntries(
    urls.map((u, i) => [String(i + 1), { url: u.replace(/\/$/, ''), container: containers[String(i + 1)] ?? '' }]),
  );
}

/**
 * F7: orquestador de resiliencia — topología real, failover-controller de billing,
 * catálogo CH-01..CH-10 con veredictos declarativos, self-heal y timeline SSE.
 */
export function buildChaos(
  config: ChaosConfig,
  docker: DockerPort & Partial<DockerOps> = new DockerodePort(config.DOCKER_SOCKET, config.DATA_NETWORK),
): ServiceKit & { failover: FailoverController; runner: ExperimentRunner | null } {
  const kit = createService({ config, version: VERSION, role: () => 'SINGLE' });
  const metrics = createChaosMetrics(kit.metrics.registry);
  kit.health.addReadyCheck('docker', async () => {
    await docker.ping();
    return { ok: true };
  });
  registerTopologyRoutes(kit, config, docker, metrics);

  const failover = new FailoverController(
    {
      nodes: Object.keys(config.BILLING_NODES).map(Number),
      containers: Object.fromEntries(Object.entries(config.BILLING_CONTAINERS).map(([k, v]) => [Number(k), v])),
      failureThreshold: config.FAILOVER_FAILURES,
      intervalMs: config.FAILOVER_CHECK_INTERVAL_MS,
      probeTimeoutMs: config.FAILOVER_PROBE_TIMEOUT_MS,
      aliasNetwork: config.ALIAS_NETWORK,
      alias: config.BILLING_ALIAS,
      reconcileEveryTicks: 4,
    },
    kit.clock,
    new HttpBillingProbe(kit.http, config.BILLING_NODES, config.CHAOS_TOKEN),
    {
      members: (n) => docker.networkMembers(n),
      connect: (n, c, a) => docker.connect(n, c, a),
      disconnect: (n, c) => docker.disconnect(n, c),
    },
    {
      failover: (r) => {
        metrics.billingFailovers.inc();
        metrics.billingFailoverSeconds.observe(r.totalMs / 1000);
        kit.logger.warn(r, 'billing failover completed');
        kit.events.publish('billing_failover', { ...r });
      },
      zombieDemoted: (z) => {
        kit.logger.warn(z, 'zombie billing primary demoted');
        kit.events.publish('double_charge_prevented', { reason: 'zombie primary demoted', ...z });
      },
      soloDeclared: (s) => {
        kit.logger.warn(s, 'billing passive down: primary switched to solo mode');
        kit.events.publish('billing_failover', { phase: 'solo', ...s });
      },
      aliasMoved: (a) => kit.logger.info(a, 'billing alias reconciled'),
      warn: (msg, ctx) => kit.logger.warn(ctx ?? {}, msg),
    },
  );
  kit.app.get('/v1/failover/state', async () => failover.status());
  if (config.FAILOVER_ENABLED) {
    kit.app.addHook('onListen', async () => failover.start());
    kit.onShutdown(() => failover.stop());
  }

  // El runner y el self-heal necesitan las operaciones destructivas del SDK.
  const ops = docker as DockerPort & DockerOps;
  const hasOps = typeof ops.kill === 'function';
  let runner: ExperimentRunner | null = null;
  if (hasOps) {
    const topo: Topo = {
      seatLock: indexed(config.SEATLOCK_URLS, config.SEATLOCK_CONTAINERS),
      pricing: indexed(config.PRICING_URLS, config.PRICING_CONTAINERS),
      billing: Object.fromEntries(
        Object.entries(config.BILLING_NODES).map(([k, u]) => [
          k,
          { url: u, container: config.BILLING_CONTAINERS[k] ?? '' },
        ]),
      ),
      booking: { url: config.BOOKING_URL, container: config.BOOKING_CONTAINER },
      edgeUrl: config.EDGE_URL,
    };
    const healer = new SelfHealer(
      ops,
      kit.clock,
      kit.logger,
      config.PROJECT_LABEL,
      config.HEAL_INTERVAL_MS,
      config.HEAL_GRACE_MS,
      {
        healed: (h) => {
          metrics.healed.inc({ group: h.group });
          kit.events.publish('healed', { ...h });
        },
      },
    );
    runner = new ExperimentRunner(buildScenarios(), {
      clock: kit.clock,
      logger: kit.logger,
      http: kit.http,
      docker: ops,
      probes: new HttpProbes(kit.http, config.SEATLOCK_URLS, config.PRICING_URLS, config.EDGE_URL),
      toxi: new ToxiproxyClient(kit.http, config.TOXIPROXY_URL),
      faults: new FaultClient(kit.http, config.CHAOS_TOKEN),
      topo,
      failover,
      events: kit.events,
      newLoad: () => new LoadGenerator(kit.http, kit.clock, config.EDGE_URL, config.JWT_SECRET),
      heal: healer,
      adminToken: config.ADMIN_TOKEN,
      artifactsDir: config.ARTIFACTS_DIR,
      targetLabel: config.TARGET_LABEL,
    });
    const r = runner;
    const scenarios = buildScenarios();

    kit.app.get('/v1/chaos/scenarios', async () => [...scenarios.values()].map(({ run: _run, ...s }) => s));
    kit.app.post('/v1/chaos/run', async (request, reply) => {
      requireChaosToken(request.headers, config.CHAOS_TOKEN);
      const body = parseOrThrow(runBody, request.body);
      const exp = r.start(body.scenario as ScenarioId, body.params, request.ctx.trace.traceId);
      metrics.experiments.inc({ scenario: body.scenario, verdict: 'started' });
      return reply
        .status(202)
        .send({ experimentId: exp.experimentId, timelineUrl: `/v1/chaos/experiments/${exp.experimentId}` });
    });
    kit.app.get('/v1/chaos/experiments', async () => r.list().slice(0, 50));
    kit.app.get('/v1/chaos/experiments/:experimentId', async (request) => {
      const { experimentId } = parseOrThrow(expParams, request.params, 'path');
      const exp = r.experiments.get(experimentId);
      if (!exp) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return exp;
    });
    kit.app.post('/v1/chaos/experiments/:experimentId/stop', async (request) => {
      requireChaosToken(request.headers, config.CHAOS_TOKEN);
      const { experimentId } = parseOrThrow(expParams, request.params, 'path');
      return r.stop(experimentId);
    });
    kit.app.get('/v1/heal/state', async () => ({ enabled: config.HEAL_ENABLED, desired: healer.desired() }));

    if (config.HEAL_ENABLED) {
      kit.app.addHook('onListen', async () => {
        const n = await healer.snapshotTemplates();
        kit.logger.info({ templates: n }, 'self-heal templates captured');
        healer.start();
      });
      kit.onShutdown(() => healer.stop());
    }
  }
  registerSseRoute(kit.app, '/v1/events', kit.events);
  return Object.assign(kit, { failover, runner });
}
