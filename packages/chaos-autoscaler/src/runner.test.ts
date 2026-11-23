import { EventBus, FakeClock, HttpClient, ProblemError, createLogger } from '@skylock/shared';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SelfHealer } from './heal.js';
import type { ContainerState, ContainerTemplate, DockerOps, DockerPort } from './infra.js';
import { ExperimentRunner, evaluate, type Scenario, type ScenarioId } from './runner.js';

const logger = createLogger({ service: 'test', nodeId: '1', level: 'silent' });

describe('evaluate (aserciones declarativas)', () => {
  it('compara observado vs umbral y falla si la métrica no se midió', () => {
    const r = evaluate(
      [
        { id: 'a', description: 'x', metric: 'electionMs', op: '<', threshold: 5000 },
        { id: 'b', description: 'y', metric: 'violations', op: '==', threshold: 0 },
        { id: 'c', description: 'z', metric: 'missing', op: '<', threshold: 1 },
        { id: 'd', description: 'w', metric: 'nan', op: '<', threshold: 1 },
      ],
      { electionMs: 1600, violations: 1, nan: Number.NaN },
    );
    expect(r.map((x) => [x.id, x.pass, x.observed])).toEqual([
      ['a', true, 1600],
      ['b', false, 1],
      ['c', false, null],
      ['d', false, null],
    ]);
  });
});

class FakeOps implements DockerOps, DockerPort {
  containers = new Map<string, ContainerState & { labels: Record<string, string> }>();
  calls: string[] = [];
  constructor(names: string[]) {
    for (const n of names) {
      this.containers.set(n, {
        exists: true,
        running: true,
        paused: false,
        status: 'running',
        health: 'healthy',
        labels: { 'com.skylock.replica-group': 'seat-lock', 'com.skylock.chaos-target': 'true' },
      });
    }
  }
  async ping() {}
  async networkMembers() {
    return [];
  }
  async connect() {}
  async disconnect() {}
  async listProjectContainers() {
    return [...this.containers]
      .filter(([, c]) => c.exists)
      .map(([name, c]) => ({
        id: name,
        name,
        labels: c.labels,
        state: c.status,
        status: 'healthy',
        networks: {},
        cpuNano: null,
      }));
  }
  private set(n: string, patch: Partial<ContainerState>) {
    const c = this.containers.get(n);
    if (c) Object.assign(c, patch);
  }
  async kill(n: string) {
    this.calls.push(`kill ${n}`);
    this.set(n, { running: false, status: 'exited' });
  }
  async stop(n: string) {
    this.set(n, { running: false, status: 'exited' });
  }
  async start(n: string) {
    this.calls.push(`start ${n}`);
    this.set(n, { running: true, status: 'running' });
  }
  async pause() {}
  async unpause() {}
  async remove(n: string) {
    this.calls.push(`remove ${n}`);
    this.set(n, { exists: false, running: false, status: 'missing' });
  }
  async setCpus() {}
  async state(n: string) {
    const c = this.containers.get(n);
    return c
      ? { exists: c.exists, running: c.running, paused: c.paused, status: c.status, health: c.health }
      : { exists: false, running: false, paused: false, status: 'missing', health: null };
  }
  async template(n: string): Promise<ContainerTemplate> {
    return {
      name: n,
      inspect: { Config: { Labels: this.containers.get(n)?.labels ?? {} } } as unknown as ContainerTemplate['inspect'],
    };
  }
  async recreate(t: ContainerTemplate) {
    this.calls.push(`recreate ${t.name}`);
    this.set(t.name, { exists: true, running: true, status: 'running' });
  }
}

describe('SelfHealer (RF-CHAOS-02)', () => {
  it('recrea un contenedor ausente desde su plantilla y arranca uno detenido tras la gracia', async () => {
    const clock = new FakeClock();
    const ops = new FakeOps(['sl-1', 'sl-2']);
    const healed: string[] = [];
    const h = new SelfHealer(ops, clock, logger, 'p', 3000, 10_000, {
      healed: (x) => healed.push(`${x.action} ${x.container}`),
    });
    expect(await h.snapshotTemplates()).toBe(2);
    await ops.remove('sl-1');
    await ops.kill('sl-2');
    await h.reconcile();
    expect(healed).toEqual(['recreated sl-1']);
    await clock.advance(10_000);
    await h.reconcile();
    expect(healed).toEqual(['recreated sl-1', 'started sl-2']);
  });

  it('no toca contenedores retenidos por un experimento', async () => {
    const clock = new FakeClock();
    const ops = new FakeOps(['sl-1']);
    const h = new SelfHealer(ops, clock, logger, 'p', 3000, 0, { healed: () => undefined });
    await h.snapshotTemplates();
    h.hold('sl-1');
    await ops.remove('sl-1');
    await h.reconcile();
    expect(ops.calls).not.toContain('recreate sl-1');
    h.release('sl-1');
    await h.reconcile();
    expect(ops.calls).toContain('recreate sl-1');
  });
});

function runnerWith(scenario: Scenario, ops: FakeOps, dir: string, clock = new FakeClock()) {
  const held: string[] = [];
  const runner = new ExperimentRunner(new Map<ScenarioId, Scenario>([[scenario.id, scenario]]), {
    clock,
    logger,
    http: new HttpClient(clock, 100),
    docker: ops,
    probes: {} as never,
    toxi: { resetAll: async () => undefined } as never,
    faults: {} as never,
    topo: { seatLock: {}, pricing: {}, billing: {}, booking: { url: '', container: '' }, edgeUrl: '' },
    failover: {} as never,
    events: new EventBus('chaos', '1', clock),
    newLoad: () => ({ samples: [], stop: async () => undefined, successRate: () => 1, p95: () => 0 }) as never,
    heal: { hold: (c) => held.push(c), release: () => undefined },
    adminToken: 'x',
    artifactsDir: dir,
    targetLabel: 'com.skylock.chaos-target=true',
  });
  return { runner, held };
}

/** Espera acotada por TIEMPO (el artefacto se escribe en disco real): falla explícitamente si no termina. */
async function finished(runner: ExperimentRunner, id: string, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const e = runner.experiments.get(id);
    if (e && (e.status === 'FINISHED' || e.status === 'DIRTY')) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`experiment ${id} did not finish within ${timeoutMs} ms`);
}

describe('ExperimentRunner', () => {
  const base: Omit<Scenario, 'run'> = {
    id: 'CH-01',
    name: 'test',
    description: '',
    risk: 'high',
    destructive: true,
    durationMs: 1,
    implementation: '',
    assertions: [{ id: 'm', description: 'métrica', metric: 'ms', op: '<', threshold: 100 }],
  };

  it('PASS con rollback ejecutado, timeline y artefacto JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chaos-'));
    const ops = new FakeOps(['sl-1']);
    const { runner } = runnerWith(
      {
        ...base,
        run: async (ctx) => {
          await ctx.assertTarget('sl-1');
          ctx.hold('sl-1');
          await ctx.docker.kill('sl-1');
          ctx.onRollback(async () => ctx.docker.start('sl-1'));
          ctx.emit('node_killed', { container: 'sl-1' });
          ctx.measure('ms', 42);
        },
      },
      ops,
      dir,
    );
    const exp = runner.start('CH-01', {}, 'trace');
    await finished(runner, exp.experimentId);
    const done = runner.experiments.get(exp.experimentId);
    expect(done).toMatchObject({ verdict: 'PASS', status: 'FINISHED' });
    expect(ops.calls).toEqual(['kill sl-1', 'start sl-1']);
    expect(done?.timeline.map((t) => t.type)).toEqual(['chaos_started', 'node_killed', 'chaos_finished']);
    const files = await readdir(join(dir, 'chaos'));
    expect(files[0]).toMatch(/^CH-01-.*\.json$/);
    expect(JSON.parse(await readFile(join(dir, 'chaos', files[0] as string), 'utf8')).verdict).toBe('PASS');
  });

  it('si el escenario falla, el rollback igual se ejecuta; si el rollback falla ⇒ DIRTY', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chaos-'));
    const ops = new FakeOps(['sl-1']);
    const { runner } = runnerWith(
      {
        ...base,
        run: async (ctx) => {
          ctx.onRollback(async () => {
            throw new Error('no pude restaurar');
          });
          throw new Error('escenario roto');
        },
      },
      ops,
      dir,
    );
    const exp = runner.start('CH-01', {}, 't');
    await finished(runner, exp.experimentId);
    expect(runner.experiments.get(exp.experimentId)).toMatchObject({
      verdict: 'FAIL',
      status: 'DIRTY',
      error: 'escenario roto',
    });
  });

  it('un objetivo sin la label de caos se rechaza (403) y solo un experimento destructivo a la vez (409)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chaos-'));
    const ops = new FakeOps(['pg']);
    const pg = ops.containers.get('pg');
    if (pg) pg.labels = {};
    let release: () => void = () => undefined;
    const { runner } = runnerWith(
      {
        ...base,
        run: async (ctx) => {
          await new Promise<void>((r) => (release = r));
          await ctx.assertTarget('pg');
        },
      },
      ops,
      dir,
    );
    const exp = runner.start('CH-01', {}, 't');
    expect(() => runner.start('CH-01', {}, 't')).toThrow(ProblemError);
    release();
    await finished(runner, exp.experimentId);
    expect(runner.experiments.get(exp.experimentId)?.error).toMatch(/not a chaos target/);
  });
});
