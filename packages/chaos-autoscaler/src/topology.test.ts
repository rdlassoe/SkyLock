import { afterEach, describe, expect, it } from 'vitest';
import { buildChaos } from './app.js';
import { loadChaosConfig } from './config.js';
import type { ContainerSummary, DockerPort } from './infra.js';
import type { ServiceKit } from '@skylock/shared';

const env = {
  SERVICE_NAME: 'chaos-autoscaler',
  NODE_ID: '1',
  PORT: '7500',
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CHAOS_TOKEN: 'chaos-token',
  ADMIN_TOKEN: 'admin-token',
  TOXIPROXY_URL: 'http://toxiproxy:8474',
  SEATLOCK_URLS: 'http://seat-lock-1:7001,http://seat-lock-2:7002,http://seat-lock-3:7003',
  PRICING_URLS: 'http://pricing-1:7201',
  BILLING_NODES: '1=http://billing-primary:7400,2=http://billing-passive:7400',
  BOOKING_URL: 'http://booking:7300',
  EDGE_URL: 'http://edge-proxy:8080',
  FAILOVER_ENABLED: 'false',
  HEAL_ENABLED: 'false',
  JWT_SECRET: 'x'.repeat(32),
};

const containers: ContainerSummary[] = [
  {
    id: 'b1',
    name: 'skylock-billing-primary',
    labels: {
      'com.docker.compose.service': 'billing-primary',
      'com.skylock.replica-group': 'billing',
      'com.skylock.node-id': '1',
      'com.skylock.chaos-target': 'true',
    },
    state: 'exited',
    status: 'none',
    networks: {
      'skylock-net': ['billing-primary'],
      'skylock-alias-net': ['skylock-billing-primary', 'billing-primary', 'billing'],
    },
    cpuNano: null,
  },
  {
    id: 'p1',
    name: 'skylock-postgres',
    labels: { 'com.docker.compose.service': 'postgres' },
    state: 'running',
    status: 'healthy',
    networks: { 'skylock-net': ['postgres'] },
    cpuNano: null,
  },
];

class FakeDocker implements DockerPort {
  pingFails = false;
  async ping(): Promise<void> {
    if (this.pingFails) throw new Error('socket unavailable');
  }
  async networkMembers(): Promise<string[]> {
    return [];
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async listProjectContainers(label: string): Promise<ContainerSummary[]> {
    expect(label).toBe('com.skylock.project=true');
    return containers;
  }
}

let kit: ServiceKit;
afterEach(async () => {
  await kit.app.close();
});

describe('chaos-autoscaler /v1/topology (F1)', () => {
  it('proyecta contenedores reales al contrato, con alias móviles y allowlist', async () => {
    const config = loadChaosConfig(env);
    kit = buildChaos(config, new FakeDocker());
    const res = await kit.app.inject({ url: '/v1/topology' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ containers: Record<string, unknown>[] }>();
    expect(body.containers).toEqual([
      {
        name: 'skylock-billing-primary',
        service: 'billing-primary',
        replicaGroup: 'billing',
        nodeId: '1',
        state: 'exited',
        health: 'none',
        role: null,
        aliases: ['billing'],
        chaosTarget: true,
        cpuNano: null,
      },
      {
        name: 'skylock-postgres',
        service: 'postgres',
        replicaGroup: null,
        nodeId: null,
        state: 'running',
        health: 'healthy',
        role: null,
        aliases: [],
        chaosTarget: false,
        cpuNano: null,
      },
    ]);
  });

  it('readiness refleja el acceso al socket de Docker', async () => {
    const docker = new FakeDocker();
    kit = buildChaos(loadChaosConfig(env), docker);
    kit.health.markStarted();
    expect((await kit.app.inject({ url: '/health/ready' })).statusCode).toBe(200);
    docker.pingFails = true;
    const res = await kit.app.inject({ url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ checks: { docker: { ok: false, detail: 'socket unavailable' } } });
  });
});
