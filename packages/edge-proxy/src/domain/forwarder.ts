import {
  ProblemError,
  fullJitterDelay,
  isRetryableError,
  perAttemptTimeout,
  type Clock,
  type Rng,
} from '@skylock/shared';
import {
  Balancer,
  CircuitBreaker,
  RetryBudget,
  type CircuitConfig,
  type CircuitState,
  type Strategy,
} from './resilience.js';

export interface UpstreamNode {
  group: string;
  id: string;
  url: string;
  /** null = aún sin health check (se considera elegible). */
  ready: boolean | null;
  inflight: number;
  ewmaMs: number;
  consecutiveHealthFailures: number;
  ejections: number;
  ejectedUntil: number | null;
  isLeader: boolean | null;
  circuit: CircuitBreaker;
}

export interface UpstreamResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface ForwardConfig {
  strategy: Strategy;
  retryBaseMs: number;
  retryCapMs: number;
  maxAttempts: number;
  retryBudgetRatio: number;
  circuit: CircuitConfig;
  outlierFailures: number;
  ejectionBaseMs: number;
  ejectionMaxMs: number;
}

export interface ForwardObserver {
  attempt(group: string, node: string, outcome: string): void;
  retry(route: string, reason: string): void;
  circuitChanged(
    group: string,
    node: string,
    from: CircuitState,
    to: CircuitState,
    stats: { events: number; failures: number; rate: number },
  ): void;
  ejected(group: string, node: string, untilMs: number, ejections: number): void;
}

export const silentForwardObserver: ForwardObserver = {
  attempt: () => undefined,
  retry: () => undefined,
  circuitChanged: () => undefined,
  ejected: () => undefined,
};

export interface ForwardRequest {
  group: string;
  route: string;
  /** Solo se reintenta si la operación es idempotente (método idempotente o Idempotency-Key, RF-EDGE-08). */
  idempotent: boolean;
  /** Presupuesto total (X-Deadline-Ms) de esta petición en el edge. */
  deadlineMs: number;
  /** Tope por intento (además del reparto del presupuesto). */
  maxAttemptMs: number;
  invoke: (node: UpstreamNode, timeoutMs: number, deadlineLeftMs: number) => Promise<UpstreamResponse>;
}

export interface ForwardResult {
  response: UpstreamResponse;
  attempts: number;
  node: string;
}

/** 5xx "de infraestructura": vale la pena intentar en otro nodo / más tarde. 501 no. */
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/**
 * Pool de upstreams + política de reenvío del edge: balanceo, circuit breaker por nodo,
 * outlier ejection por health checks, reparto del deadline entre intentos (RF-EDGE-06),
 * retries con backoff + full jitter (RF-EDGE-02) limitados por el retry budget (RF-EDGE-03).
 */
export class Forwarder {
  readonly groups = new Map<string, UpstreamNode[]>();
  readonly budget: RetryBudget;
  private readonly balancer: Balancer;

  constructor(
    private readonly cfg: ForwardConfig,
    private readonly clock: Clock,
    private readonly rng: Rng,
    private readonly obs: ForwardObserver = silentForwardObserver,
  ) {
    this.budget = new RetryBudget(cfg.retryBudgetRatio, clock);
    this.balancer = new Balancer(cfg.strategy, rng);
  }

  addGroup(group: string, nodes: Record<string, string>): void {
    this.groups.set(
      group,
      Object.entries(nodes).map(([id, url]) => ({
        group,
        id,
        url: url.replace(/\/$/, ''),
        ready: null,
        inflight: 0,
        ewmaMs: 50,
        consecutiveHealthFailures: 0,
        ejections: 0,
        ejectedUntil: null,
        isLeader: null,
        circuit: new CircuitBreaker(this.cfg.circuit, this.clock, (from, to, stats) =>
          this.obs.circuitChanged(group, id, from, to, stats),
        ),
      })),
    );
  }

  nodes(group: string): UpstreamNode[] {
    return this.groups.get(group) ?? [];
  }

  private isEjected(n: UpstreamNode): boolean {
    return n.ejectedUntil !== null && this.clock.monotonicMs() < n.ejectedUntil;
  }

  /**
   * Elegibles: no expulsados, no marcados no-ready y con el circuito permitiendo el intento.
   * Si TODOS están expulsados se ignora la expulsión ("panic mode", como Envoy): mejor intentar
   * que rechazar todo por una sonda de salud pesimista.
   */
  private candidates(group: string, exclude: Set<string>): UpstreamNode[] {
    const all = this.nodes(group).filter((n) => !exclude.has(n.id) && n.circuit.canAttempt());
    const healthy = all.filter((n) => !this.isEjected(n) && n.ready !== false);
    return healthy.length > 0 ? healthy : all;
  }

  async forward(req: ForwardRequest): Promise<ForwardResult> {
    this.budget.deposit();
    const deadlineAt = this.clock.monotonicMs() + req.deadlineMs;
    const tried = new Set<string>();
    let last: { response?: UpstreamResponse; error?: unknown; node: string } | null = null;
    let attempts = 0;
    for (let attempt = 0; attempt < this.cfg.maxAttempts; attempt++) {
      let pool = this.candidates(req.group, tried);
      if (pool.length === 0) pool = this.candidates(req.group, new Set()); // grupo de un solo nodo: reintenta el mismo
      // Sonda prioritaria: un nodo con el circuito abierto y el tiempo de espera cumplido recibe la
      // siguiente petición. Si se dejara al balanceador, su EWMA (congelada en el valor del fallo, p. ej.
      // 2 s tras CH-03) le haría perder siempre el sorteo p2c y el circuito no se cerraría NUNCA aunque
      // el nodo estuviera sano (hallazgo al preparar la exposición: pricing-3 abierto indefinidamente).
      const probe = pool.find((n) => n.circuit.state === 'open');
      const node = probe ?? this.balancer.pick(pool);
      if (!node) {
        if (last) break;
        throw new ProblemError({
          status: 503,
          code: 'CIRCUIT_OPEN',
          detail: `No ${req.group} upstream available (circuits open)`,
          retryable: true,
          retryAfterMs: this.cfg.circuit.openMs,
        });
      }
      tried.add(node.id);
      node.circuit.acquire();
      const left = Math.floor(deadlineAt - this.clock.monotonicMs());
      const timeout = perAttemptTimeout(left, this.cfg.maxAttempts - attempt, req.maxAttemptMs);
      if (timeout <= 0) break;
      attempts++;
      node.inflight++;
      const t0 = this.clock.monotonicMs();
      let failure: string | null = null;
      try {
        const response = await req.invoke(node, timeout, left);
        last = { response, node: node.id };
        if (RETRYABLE_STATUS.has(response.status)) failure = `http_${response.status}`;
      } catch (err) {
        last = { error: err, node: node.id };
        if (err instanceof ProblemError && !err.retryable) throw err;
        failure = isRetryableError(err)
          ? (err as { name?: string }).name === 'TimeoutError'
            ? 'timeout'
            : 'transport'
          : 'error';
      } finally {
        node.inflight--;
        const dt = this.clock.monotonicMs() - t0;
        node.ewmaMs = node.ewmaMs * 0.8 + dt * 0.2;
      }
      if (failure === null) {
        // Una sonda exitosa cierra el circuito: la latencia del fallo deja de contar.
        if (node.circuit.state === 'half_open') node.ewmaMs = this.clock.monotonicMs() - t0;
        node.circuit.onSuccess();
        this.obs.attempt(req.group, node.id, 'ok');
        return { response: (last as { response: UpstreamResponse }).response, attempts, node: node.id };
      }
      node.circuit.onFailure();
      this.obs.attempt(req.group, node.id, failure);
      if (!req.idempotent || attempt === this.cfg.maxAttempts - 1) break;
      if (!this.budget.tryWithdraw()) {
        this.obs.retry(req.route, 'budget_exhausted');
        break;
      }
      const delay = fullJitterDelay(attempt, { baseMs: this.cfg.retryBaseMs, capMs: this.cfg.retryCapMs }, this.rng);
      if (this.clock.monotonicMs() + delay >= deadlineAt) {
        this.obs.retry(req.route, 'deadline');
        break;
      }
      this.obs.retry(req.route, failure);
      await this.clock.sleep(delay);
    }
    if (last?.response) return { response: last.response, attempts, node: last.node };
    const err = last?.error;
    const timedOut = (err as { name?: string } | undefined)?.name === 'TimeoutError';
    throw new ProblemError({
      status: timedOut ? 504 : 503,
      code: timedOut ? 'DEADLINE_EXCEEDED' : 'DEPENDENCY_UNAVAILABLE',
      detail: `${req.group} unavailable after ${attempts} attempt(s): ${(err as Error | undefined)?.message ?? 'no attempt possible'}`,
      retryable: true,
      retryAfterMs: 1000,
    });
  }

  /** Resultado de un health check activo (RF-EDGE-05/09). */
  recordHealth(node: UpstreamNode, ok: boolean): void {
    node.ready = ok;
    if (ok) {
      node.consecutiveHealthFailures = 0;
      // Tras una expulsión cumplida y un check sano, el historial decae (no castiga para siempre).
      if (node.ejectedUntil !== null && this.clock.monotonicMs() >= node.ejectedUntil) {
        node.ejectedUntil = null;
        node.ejections = Math.max(0, node.ejections - 1);
      }
      return;
    }
    node.consecutiveHealthFailures++;
    if (node.consecutiveHealthFailures >= this.cfg.outlierFailures && !this.isEjected(node)) {
      const ms = Math.min(this.cfg.ejectionMaxMs, this.cfg.ejectionBaseMs * 2 ** node.ejections);
      node.ejections++;
      node.ejectedUntil = this.clock.monotonicMs() + ms;
      node.consecutiveHealthFailures = 0;
      this.obs.ejected(node.group, node.id, ms, node.ejections);
    }
  }

  snapshot() {
    const now = this.clock.monotonicMs();
    return [...this.groups.values()].flat().map((n) => ({
      upstream: n.group,
      node: n.id,
      url: n.url,
      ready: n.ready !== false,
      circuit: n.circuit.state,
      ejected: this.isEjected(n),
      ejectedForMs: n.ejectedUntil !== null && now < n.ejectedUntil ? Math.round(n.ejectedUntil - now) : null,
      consecutiveHealthFailures: n.consecutiveHealthFailures,
      inflight: n.inflight,
      ewmaLatencyMs: Math.round(n.ewmaMs * 10) / 10,
      isLeader: n.isLeader,
    }));
  }
}
