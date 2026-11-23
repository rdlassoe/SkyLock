import type { ServiceKit } from '@skylock/shared';
import { serviceUrlMap, type ChaosConfig } from './config.js';
import { sortTopology, toTopologyContainer, LABEL } from './domain.js';
import type { DockerPort } from './infra.js';
import type { ChaosMetrics } from './metrics.js';

interface MetaBody {
  role?: unknown;
}

export function registerTopologyRoutes(
  kit: ServiceKit,
  config: ChaosConfig,
  docker: DockerPort,
  metrics: ChaosMetrics,
): void {
  const urls = serviceUrlMap(config);

  /** Rol real consultado a `/v1/meta` del propio nodo (nunca deducido de la config). */
  const roleOf = async (service: string, running: boolean): Promise<string | null> => {
    const base = urls.get(service);
    if (!base || !running) return null;
    try {
      const res = await kit.http.request<MetaBody>({ method: 'GET', url: `${base}/v1/meta`, timeoutMs: 300 });
      return res.status === 200 && typeof res.body.role === 'string' ? res.body.role : null;
    } catch (err) {
      kit.logger.debug({ err: (err as Error).message, service }, 'meta unreachable');
      return null;
    }
  };

  kit.app.get('/v1/topology', async () => {
    const containers = await docker.listProjectContainers(config.PROJECT_LABEL);
    const projected = await Promise.all(
      containers.map(async (c) =>
        toTopologyContainer(
          c,
          config.ALIAS_NETWORK,
          await roleOf(c.labels[LABEL.composeService] ?? '', c.state === 'running'),
        ),
      ),
    );
    metrics.projectContainers.reset();
    for (const c of projected) metrics.projectContainers.inc({ state: c.state });
    return { ts: kit.clock.now(), containers: sortTopology(projected) };
  });
}
