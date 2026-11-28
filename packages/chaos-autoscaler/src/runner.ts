import {
  ProblemError,
  type Clock,
  type DomainEventType,
  type EventBus,
  type HttpClient,
  type Logger,
} from '@skylock/shared';
import { mkdir, writeFile } from 'node:fs/promises';
import { v7 as uuidv7 } from 'uuid';
import type { FaultClient, LoadGenerator, Probes, ToxiproxyClient } from './clients.js';
import type { FailoverController } from './failover.js';
import type { DockerOps } from './infra.js';

export type ScenarioId =
  | 'CH-01'
  | 'CH-02'
  | 'CH-03'
  | 'CH-04'
  | 'CH-05'
  | 'CH-06'
  | 'CH-07'
  | 'CH-08'
  | 'CH-09'
  | 'CH-10'
  | 'CH-11';

/** Aserción declarativa: el veredicto NO se decide "mirando" (RF-CHAOS-03). */
export interface Assertion {
  id: string;
  description: string;
  metric: string;
  op: '<' | '<=' | '==' | '>=' | '>';
  threshold: number;
  unit?: string;
}

export interface AssertionResult extends Assertion {
  observed: number | null;
  pass: boolean;
}

export interface TimelineEvent {
  type: string;
  at: number;
  monotonicMs: number;
  data: Record<string, unknown>;
}

export interface Topo {
  seatLock: Record<string, { url: string; container: string }>;
  pricing: Record<string, { url: string; container: string }>;
  billing: Record<string, { url: string; container: string }>;
  booking: { url: string; container: string };
  edgeUrl: string;
}

export interface ScenarioContext {
  clock: Clock;
  logger: Logger;
  http: HttpClient;
  docker: DockerOps;
  probes: Probes;
  toxi: ToxiproxyClient;
  faults: FaultClient;
  topo: Topo;
  failover: FailoverController;
  load: LoadGenerator;
  params: Record<string, unknown>;
  adminToken: string;
  /** Registra un evento en el timeline del experimento (y lo publica por SSE). */
  emit(type: string, data?: Record<string, unknown>): void;
  /** Observable medido que alimenta las aserciones. */
  measure(name: string, value: number): void;
  onRollback(fn: () => Promise<void>): void;
  /** Evita que el self-heal "repare" un contenedor que el experimento rompió a propósito. */
  hold(container: string): void;
  /** RF-CHAOS-04: solo contenedores del proyecto marcados como objetivo de caos. */
  assertTarget(container: string): Promise<void>;
  seedEvent(rows: number): Promise<{ eventId: string; seats: string[] }>;
  /** Espera activa con deadline (nunca un sleep fijo como sincronización, §13.8). Devuelve ms o null. */
  waitFor(pred: () => Promise<boolean>, timeoutMs: number, stepMs?: number): Promise<number | null>;
}

export interface Scenario {
  id: ScenarioId;
  name: string;
  description: string;
  risk: 'low' | 'medium' | 'high';
  destructive: boolean;
  durationMs: number;
  implementation: string;
  assertions: Assertion[];
  run(ctx: ScenarioContext): Promise<void>;
}

export interface Experiment {
  experimentId: string;
  scenario: ScenarioId;
  status: 'PENDING' | 'RUNNING' | 'ROLLING_BACK' | 'FINISHED' | 'DIRTY';
  verdict: 'PASS' | 'FAIL' | null;
  startedAt: number;
  finishedAt: number | null;
  traceId: string;
  params: Record<string, unknown>;
  timeline: TimelineEvent[];
  measurements: Record<string, number>;
  assertions: AssertionResult[];
  load: { requests: number; successRate: number; p95Ms: number; statuses: Record<string, number> } | null;
  error: string | null;
  rollbackError: string | null;
  artifactPath: string | null;
}

const compare = (v: number, op: Assertion['op'], t: number): boolean =>
  op === '<' ? v < t : op === '<=' ? v <= t : op === '==' ? v === t : op === '>=' ? v >= t : v > t;

export function evaluate(assertions: Assertion[], measured: Record<string, number>): AssertionResult[] {
  return assertions.map((a) => {
    const v = measured[a.metric];
    const observed = v === undefined || Number.isNaN(v) ? null : v;
    return { ...a, observed, pass: observed !== null && compare(observed, a.op, a.threshold) };
  });
}

export interface RunnerDeps {
  clock: Clock;
  logger: Logger;
  http: HttpClient;
  docker: DockerOps;
  probes: Probes;
  toxi: ToxiproxyClient;
  faults: FaultClient;
  topo: Topo;
  failover: FailoverController;
  events: EventBus;
  newLoad: () => LoadGenerator;
  heal: { hold(c: string): void; release(c: string): void };
  adminToken: string;
  artifactsDir: string;
  targetLabel: string;
}

/**
 * Ejecuta escenarios de caos: máximo un experimento destructivo a la vez (RF-CHAOS-04), rollback
 * garantizado en `finally` (RF-CHAOS-05: si falla ⇒ DIRTY), timeline con timestamps (RF-CHAOS-06),
 * veredicto por aserciones declarativas y artefacto JSON en artifacts/chaos/.
 */
export class ExperimentRunner {
  readonly experiments = new Map<string, Experiment>();
  private running: string | null = null;

  constructor(
    private readonly scenarios: Map<ScenarioId, Scenario>,
    private readonly d: RunnerDeps,
  ) {}

  list(): Experiment[] {
    return [...this.experiments.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  start(id: ScenarioId, params: Record<string, unknown>, traceId: string): Experiment {
    const sc = this.scenarios.get(id);
    if (!sc) throw new ProblemError({ status: 400, code: 'VALIDATION_ERROR', detail: `Unknown scenario ${id}` });
    if (sc.destructive && this.running) {
      throw new ProblemError({
        status: 409,
        code: 'CHAOS_BUSY',
        detail: `Experiment ${this.running} is still running`,
        retryAfterMs: 5000,
      });
    }
    const exp: Experiment = {
      experimentId: uuidv7(),
      scenario: id,
      status: 'RUNNING',
      verdict: null,
      startedAt: this.d.clock.now(),
      finishedAt: null,
      traceId,
      params,
      timeline: [],
      measurements: {},
      assertions: [],
      load: null,
      error: null,
      rollbackError: null,
      artifactPath: null,
    };
    this.experiments.set(exp.experimentId, exp);
    if (sc.destructive) this.running = exp.experimentId;
    void this.execute(sc, exp).finally(() => {
      if (this.running === exp.experimentId) this.running = null;
    });
    return exp;
  }

  /** Detiene un experimento: sus rollbacks corren en su `finally`; aquí además se restaura la red. */
  async stop(experimentId: string): Promise<Experiment> {
    const exp = this.experiments.get(experimentId);
    if (!exp)
      throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `Experiment ${experimentId} not found` });
    await this.d.toxi.resetAll();
    return exp;
  }

  private async execute(sc: Scenario, exp: Experiment): Promise<void> {
    const rollbacks: (() => Promise<void>)[] = [];
    const held: string[] = [];
    const load = this.d.newLoad();
    const t0 = this.d.clock.monotonicMs();
    const emit = (type: string, data: Record<string, unknown> = {}): void => {
      exp.timeline.push({
        type,
        at: this.d.clock.now(),
        monotonicMs: Math.round(this.d.clock.monotonicMs() - t0),
        data,
      });
      this.d.events.publish(
        type as DomainEventType,
        { experimentId: exp.experimentId, scenario: sc.id, ...data },
        exp.traceId,
      );
    };
    const ctx: ScenarioContext = {
      clock: this.d.clock,
      logger: this.d.logger,
      http: this.d.http,
      docker: this.d.docker,
      probes: this.d.probes,
      toxi: this.d.toxi,
      faults: this.d.faults,
      topo: this.d.topo,
      failover: this.d.failover,
      load,
      params: exp.params,
      adminToken: this.d.adminToken,
      emit,
      measure: (name, value) => {
        exp.measurements[name] = Math.round(value * 1000) / 1000;
      },
      onRollback: (fn) => {
        rollbacks.push(fn);
      },
      hold: (c) => {
        held.push(c);
        this.d.heal.hold(c);
      },
      assertTarget: async (c) => {
        const t = await this.d.docker.template(c);
        const [k, v] = this.d.targetLabel.split('=') as [string, string];
        if (t.inspect.Config.Labels?.[k] !== v) {
          throw new ProblemError({ status: 403, code: 'CHAOS_FORBIDDEN_TARGET', detail: `${c} is not a chaos target` });
        }
      },
      seedEvent: (rows) => this.seedEvent(exp.scenario, rows),
      waitFor: async (pred, timeoutMs, stepMs = 100) => {
        const s = this.d.clock.monotonicMs();
        for (;;) {
          if (await pred().catch(() => false)) return Math.round(this.d.clock.monotonicMs() - s);
          if (this.d.clock.monotonicMs() - s > timeoutMs) return null;
          await this.d.clock.sleep(stepMs);
        }
      },
    };
    emit('chaos_started', { name: sc.name, params: exp.params });
    this.d.logger.warn({ experimentId: exp.experimentId, scenario: sc.id }, 'chaos experiment started');
    try {
      await sc.run(ctx);
    } catch (err) {
      exp.error = err instanceof Error ? err.message : String(err);
      emit('chaos_error', { error: exp.error });
      this.d.logger.error({ err: exp.error, scenario: sc.id }, 'chaos scenario failed');
    } finally {
      exp.status = 'ROLLING_BACK';
      await load.stop().catch(() => undefined);
      for (const fn of rollbacks.reverse()) {
        try {
          await fn();
        } catch (err) {
          exp.rollbackError = `${exp.rollbackError ?? ''}${(err as Error).message}; `;
        }
      }
      for (const c of held) this.d.heal.release(c);
      exp.load =
        load.samples.length > 0
          ? {
              requests: load.samples.length,
              successRate: Math.round(load.successRate() * 1000) / 1000,
              p95Ms: load.p95(),
              statuses: load.statusHistogram(),
            }
          : null;
      exp.assertions = evaluate(sc.assertions, exp.measurements);
      exp.verdict = exp.error === null && exp.assertions.every((a) => a.pass) ? 'PASS' : 'FAIL';
      const finalStatus = exp.rollbackError ? 'DIRTY' : 'FINISHED';
      exp.finishedAt = this.d.clock.now();
      emit('chaos_finished', { verdict: exp.verdict, status: finalStatus });
      // El estado final se publica DESPUÉS de escribir el artefacto: quien lea FINISHED ya tiene artifactPath.
      await this.writeArtifact(exp, finalStatus);
      exp.status = finalStatus;
      this.d.logger.warn(
        { experimentId: exp.experimentId, scenario: sc.id, verdict: exp.verdict, status: exp.status },
        'chaos experiment finished',
      );
    }
  }

  private async writeArtifact(exp: Experiment, finalStatus: Experiment['status']): Promise<void> {
    try {
      const dir = `${this.d.artifactsDir}/chaos`;
      await mkdir(dir, { recursive: true });
      const ts = new Date(exp.startedAt).toISOString().replace(/[:.]/g, '-');
      const path = `${dir}/${exp.scenario}-${ts}.json`;
      exp.artifactPath = path.replace(this.d.artifactsDir, 'artifacts');
      await writeFile(path, JSON.stringify({ ...exp, status: finalStatus }, null, 2));
    } catch (err) {
      this.d.logger.error({ err: (err as Error).message }, 'could not write chaos artifact');
    }
  }

  /** Evento propio del experimento (asientos + precio) para la carga de reservas. */
  private async seedEvent(prefix: string, rows: number): Promise<{ eventId: string; seats: string[] }> {
    const eventId = `${prefix}-${Date.now()}`;
    const leader = await this.d.probes.seatLeader();
    const base = leader
      ? this.d.topo.seatLock[String(leader.nodeId)]?.url
      : Object.values(this.d.topo.seatLock)[0]?.url;
    const r = await this.d.http.request({
      method: 'POST',
      url: `${base}/v1/events`,
      body: { eventId, name: `chaos ${prefix}`, zones: [{ zone: 'A', rows, seatsPerRow: 10 }] },
      headers: { 'x-admin-token': this.d.adminToken },
      timeoutMs: 3000,
    });
    if (r.status !== 201) throw new Error(`seed seat-lock ${r.status}`);
    const pricingUrls = Object.values(this.d.topo.pricing).map((p) => p.url);
    await this.d.http.request({
      method: 'POST',
      url: `${pricingUrls[0]}/v1/pricing/${eventId}/rebase`,
      body: { zone: 'A', basePrice: 10_000 },
      headers: { 'x-admin-token': this.d.adminToken },
      timeoutMs: 2000,
    });
    for (let i = 0; i < 50; i++) {
      const ok = await Promise.all(
        pricingUrls.map((u) =>
          this.d.http.request({ method: 'GET', url: `${u}/v1/pricing/${eventId}`, timeoutMs: 500 }).then(
            (x) => x.status === 200,
            () => false,
          ),
        ),
      );
      if (ok.every(Boolean)) break;
      await this.d.clock.sleep(100);
    }
    const seats: string[] = [];
    for (let row = 1; row <= rows; row++)
      for (let k = 0; k < 10; k++) seats.push(`${eventId}:A:${row}${String.fromCharCode(65 + k)}`);
    return { eventId, seats };
  }
}
