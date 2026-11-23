import { HEADER, signJwt, type Clock, type HttpClient } from '@skylock/shared';
import { randomUUID } from 'node:crypto';

export interface SeatNodeState {
  nodeId: number;
  role: string;
  leaderId: number | null;
  term: number;
  commitLsn: number;
}

export interface Probes {
  seatStates(): Promise<(SeatNodeState | null)[]>;
  /** Líder acordado por todos los nodos que responden (null si no hay acuerdo). */
  seatLeader(): Promise<SeatNodeState | null>;
  seatInvariantViolations(): Promise<number>;
  pricingStates(): Promise<({ nodeId: string; digestHash: string; converged: boolean; stale: boolean } | null)[]>;
  billingAudit(nodeUrl: string): Promise<{
    duplicateTxIds: number;
    capturedCents: number;
    transactionsCents: number;
    receiptsCents: number;
  } | null>;
  edgeMetric(name: string, filter: (labels: string) => boolean): Promise<number>;
  serviceMetric(baseUrl: string, name: string, filter: (labels: string) => boolean): Promise<number>;
}

/** Sondas de solo lectura sobre las APIs de los servicios (nunca sus bases de datos, §13.10). */
export class HttpProbes implements Probes {
  constructor(
    private readonly http: HttpClient,
    private readonly seatUrls: string[],
    private readonly pricingUrls: string[],
    private readonly edgeUrl: string,
  ) {}

  private async get<T>(url: string, timeoutMs = 400): Promise<T | null> {
    try {
      const r = await this.http.request<T>({ method: 'GET', url, timeoutMs });
      return r.status === 200 ? r.body : null;
    } catch {
      return null; // nodo caído o aislado
    }
  }

  seatStates() {
    return Promise.all(this.seatUrls.map((u) => this.get<SeatNodeState>(`${u}/v1/cluster/state`)));
  }

  async seatLeader(): Promise<SeatNodeState | null> {
    const live = (await this.seatStates()).filter((s): s is SeatNodeState => s !== null);
    const leaders = live.filter((s) => s.role === 'LEADER');
    if (leaders.length !== 1) return null;
    const l = leaders[0] as SeatNodeState;
    return live.every((s) => s.nodeId === l.nodeId || s.leaderId === l.nodeId) ? l : null;
  }

  async seatInvariantViolations(): Promise<number> {
    const all = await Promise.all(
      this.seatUrls.map((u) => this.get<{ violations: number }>(`${u}/v1/audit/invariants`)),
    );
    return all.reduce((s, a) => s + (a?.violations ?? 0), 0);
  }

  pricingStates() {
    return Promise.all(
      this.pricingUrls.map((u) =>
        this.get<{ nodeId: string; digestHash: string; converged: boolean; stale: boolean }>(`${u}/v1/gossip/state`),
      ),
    );
  }

  billingAudit(nodeUrl: string) {
    return this.get<{
      duplicateTxIds: number;
      capturedCents: number;
      transactionsCents: number;
      receiptsCents: number;
    }>(`${nodeUrl}/v1/audit/ledger`, 1500);
  }

  async serviceMetric(baseUrl: string, name: string, filter: (labels: string) => boolean): Promise<number> {
    try {
      const r = await this.http.request<string>({ method: 'GET', url: `${baseUrl}/metrics`, timeoutMs: 1000 });
      return String(r.body)
        .split('\n')
        .filter((l) => l.startsWith(`${name}{`) || l.startsWith(`${name} `))
        .filter((l) => filter(l.slice(name.length, l.lastIndexOf(' '))))
        .reduce((s, l) => s + Number(l.slice(l.lastIndexOf(' ') + 1)), 0);
    } catch {
      return Number.NaN; // métrica no disponible
    }
  }

  edgeMetric(name: string, filter: (labels: string) => boolean) {
    return this.serviceMetric(this.edgeUrl, name, filter);
  }
}

/** Cliente mínimo de la API de Toxiproxy (los proxies de ADR-0007 §1). */
export class ToxiproxyClient {
  constructor(
    private readonly http: HttpClient,
    private readonly base: string,
  ) {}

  async setEnabled(proxy: string, enabled: boolean): Promise<void> {
    const r = await this.http.request({
      method: 'POST',
      url: `${this.base}/proxies/${proxy}`,
      body: { enabled },
      timeoutMs: 2000,
    });
    if (r.status !== 200) throw new Error(`toxiproxy ${proxy} → ${r.status}`);
  }

  async addToxic(
    proxy: string,
    name: string,
    type: string,
    attributes: Record<string, number>,
    toxicity = 1,
  ): Promise<void> {
    const r = await this.http.request({
      method: 'POST',
      url: `${this.base}/proxies/${proxy}/toxics`,
      body: { name, type, attributes, toxicity, stream: 'downstream' },
      timeoutMs: 2000,
    });
    if (r.status !== 200 && r.status !== 409) throw new Error(`toxic ${name} en ${proxy} → ${r.status}`);
  }

  async removeToxic(proxy: string, name: string): Promise<void> {
    await this.http.request({ method: 'DELETE', url: `${this.base}/proxies/${proxy}/toxics/${name}`, timeoutMs: 2000 });
  }

  /** Restaura TODOS los proxies: habilitados y sin toxics (rollback garantizado, RF-CHAOS-05). */
  async resetAll(): Promise<void> {
    const r = await this.http.request({ method: 'POST', url: `${this.base}/reset`, timeoutMs: 3000 });
    if (r.status !== 204 && r.status !== 200) throw new Error(`toxiproxy reset → ${r.status}`);
  }
}

/** Fallos HTTP con TTL vía `/internal/faults` (ADR-0007 §3). */
export class FaultClient {
  constructor(
    private readonly http: HttpClient,
    private readonly chaosToken: string,
  ) {}

  async inject(baseUrl: string, spec: Record<string, unknown>): Promise<void> {
    const r = await this.http.request({
      method: 'POST',
      url: `${baseUrl}/internal/faults`,
      body: spec,
      headers: { [HEADER.chaosToken]: this.chaosToken },
      timeoutMs: 2000,
    });
    if (r.status !== 201) throw new Error(`fault en ${baseUrl} → ${r.status}`);
  }

  async clear(baseUrl: string): Promise<void> {
    await this.http.request({
      method: 'DELETE',
      url: `${baseUrl}/internal/faults`,
      headers: { [HEADER.chaosToken]: this.chaosToken },
      timeoutMs: 2000,
    });
  }
}

export interface LoadSample {
  seat: string;
  /** Inicio de la petición (epoch ms). */
  startedAt: number;
  /** Fin de la petición (epoch ms). */
  t: number;
  ok: boolean;
  status: number;
  ms: number;
}

/**
 * Carga de reservas reales a través del edge (como haría un usuario) durante el experimento.
 * Cada petición reserva un asiento distinto de un evento propio del experimento.
 */
export class LoadGenerator {
  readonly samples: LoadSample[] = [];
  private running = false;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly http: HttpClient,
    private readonly clock: Clock,
    private readonly edgeUrl: string,
    private readonly jwtSecret: string,
  ) {}

  start(eventId: string, seats: string[], rps: number): void {
    this.running = true;
    let i = 0;
    const gap = Math.max(5, Math.floor(1000 / rps));
    this.loop = (async () => {
      const inflight = new Set<Promise<void>>();
      while (this.running && i < seats.length) {
        const seat = seats[i++] as string;
        const p = this.one(eventId, seat).finally(() => inflight.delete(p));
        inflight.add(p);
        await this.clock.sleep(gap);
      }
      await Promise.all(inflight);
    })();
  }

  private async one(eventId: string, seat: string): Promise<void> {
    const t0 = this.clock.monotonicMs();
    const startedAt = this.clock.now();
    const sub = `chaos-${randomUUID().slice(0, 8)}`;
    try {
      const r = await this.http.request({
        method: 'POST',
        url: `${this.edgeUrl}/v1/reservations`,
        body: { eventId, seatIds: [seat] },
        headers: {
          authorization: `Bearer ${signJwt({ sub }, this.jwtSecret, Math.floor(this.clock.now() / 1000))}`,
          [HEADER.idempotencyKey]: randomUUID(),
        },
        timeoutMs: 8000,
      });
      this.samples.push({
        seat,
        startedAt,
        t: this.clock.now(),
        ok: r.status === 201,
        status: r.status,
        ms: this.clock.monotonicMs() - t0,
      });
    } catch {
      this.samples.push({
        seat,
        startedAt,
        t: this.clock.now(),
        ok: false,
        status: 0,
        ms: this.clock.monotonicMs() - t0,
      });
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  /** Primer éxito posterior a `since` (epoch ms) ⇒ tiempo hasta recuperar escrituras. */
  firstSuccessAfter(since: number): number | null {
    // Solo peticiones INICIADAS tras `since`: las que solo terminan después pudo procesarlas el nodo
    // antes del fallo y darían tiempos de recuperación irreales (hallazgo CH-01: "40 ms").
    const s = this.samples.filter((x) => x.ok && x.startedAt >= since).sort((a, b) => a.t - b.t)[0];
    return s ? s.t - since : null;
  }

  successRate(from = 0, to = Infinity): number {
    const xs = this.samples.filter((x) => x.t >= from && x.t <= to);
    return xs.length ? xs.filter((x) => x.ok).length / xs.length : 1;
  }

  /** Distribución de códigos HTTP (0 = error de red/timeout) para diagnosticar fallos. */
  statusHistogram(): Record<string, number> {
    const h: Record<string, number> = {};
    for (const x of this.samples) h[String(x.status)] = (h[String(x.status)] ?? 0) + 1;
    return h;
  }

  p95(): number {
    const ms = this.samples.map((s) => s.ms).sort((a, b) => a - b);
    return ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] ?? 0) : 0;
  }
}
