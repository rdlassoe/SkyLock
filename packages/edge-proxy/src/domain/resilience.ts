import type { Clock, Rng } from '@skylock/shared';

// ── Circuit breaker (RF-EDGE-04) ─────────────────────────────────────────────

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitConfig {
  /** Mínimo de fallos en la ventana para abrir. */
  failureThreshold: number;
  /** Y además, tasa de fallos en la ventana (0..1). Ver ADR-0008 §2. */
  failureRate: number;
  windowMs: number;
  /** Tiempo en `open` antes de dejar pasar sondas. */
  openMs: number;
  halfOpenProbes: number;
  /** Peticiones mínimas en la ventana antes de evaluar la tasa de fallos. */
  minimumRequests: number;
}

/**
 * closed → open (≥ threshold fallos Y ≥ failureRate en la ventana) → half_open (N sondas) → closed/open.
 * Solo conteo ("5 fallos / 10 s") abriría el circuito ante una degradación parcial del 30 % a
 * ~100 rps, hundiendo el éxito: se exige también la tasa (decisión documentada en ADR-0008).
 */
export class CircuitBreaker {
  state: CircuitState = 'closed';
  private events: { t: number; ok: boolean }[] = [];
  private openedAt = 0;
  private probes = 0;

  constructor(
    private readonly cfg: CircuitConfig,
    private readonly clock: Clock,
    private readonly onChange: (
      from: CircuitState,
      to: CircuitState,
      stats: { events: number; failures: number; rate: number },
    ) => void = () => undefined,
  ) {}

  private set(to: CircuitState): void {
    if (to === this.state) return;
    const from = this.state;
    this.state = to;
    this.onChange(from, to, this.stats());
  }

  /** ¿Se puede intentar? (sin consumir sonda). */
  canAttempt(): boolean {
    if (this.state === 'closed') return true;
    if (this.state === 'open') return this.clock.monotonicMs() - this.openedAt >= this.cfg.openMs;
    return this.probes < this.cfg.halfOpenProbes;
  }

  /** Reserva el intento (en half_open consume una sonda). Llamar solo tras `canAttempt()`. */
  acquire(): void {
    if (this.state === 'open') {
      this.set('half_open');
      this.probes = 0;
    }
    if (this.state === 'half_open') this.probes++;
  }

  onSuccess(): void {
    if (this.state === 'half_open') {
      this.events = [];
      this.set('closed');
      return;
    }
    this.record(true);
  }

  onFailure(): void {
    if (this.state === 'half_open') {
      this.trip();
      return;
    }
    this.record(false);
    const fails = this.events.filter((e) => !e.ok).length;
    // Volumen mínimo antes de evaluar la tasa: con la ventana casi vacía, 5 fallos de 8 por azar
    // abrían el circuito ante un 30 % real de errores (hallazgo del checkpoint F6).
    if (this.events.length < this.cfg.minimumRequests) return;
    if (fails >= this.cfg.failureThreshold && fails / this.events.length >= this.cfg.failureRate) this.trip();
  }

  /** Estadística de la ventana (diagnóstico: se adjunta a cada transición en el log). */
  stats(): { events: number; failures: number; rate: number } {
    const failures = this.events.filter((e) => !e.ok).length;
    return {
      events: this.events.length,
      failures,
      rate: this.events.length ? Math.round((failures / this.events.length) * 100) / 100 : 0,
    };
  }

  private trip(): void {
    this.openedAt = this.clock.monotonicMs();
    this.probes = 0;
    this.set('open');
  }

  private record(ok: boolean): void {
    const now = this.clock.monotonicMs();
    this.events.push({ t: now, ok });
    const from = now - this.cfg.windowMs;
    while (this.events.length > 0 && (this.events[0]?.t ?? 0) < from) this.events.shift();
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
  }
}

// ── Retry budget (RF-EDGE-03) ────────────────────────────────────────────────

/**
 * Token bucket global: cada petición de cliente deposita `ratio` tokens; cada reintento cuesta 1.
 * En régimen, los reintentos ≤ ratio × peticiones ⇒ **amplificación ≤ 1 + ratio** aunque el
 * upstream falle al 100 % (evita retry storms). `minPerSecond` permite reintentar con poco tráfico.
 */
export class RetryBudget {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly ratio: number,
    private readonly clock: Clock,
    private readonly maxTokens = 50,
    private readonly minPerSecond = 1,
  ) {
    this.tokens = Math.min(maxTokens, 10);
    this.lastRefill = clock.monotonicMs();
  }

  private refill(): void {
    const now = this.clock.monotonicMs();
    this.tokens = Math.min(this.maxTokens, this.tokens + ((now - this.lastRefill) / 1000) * this.minPerSecond);
    this.lastRefill = now;
  }

  deposit(): void {
    this.refill();
    this.tokens = Math.min(this.maxTokens, this.tokens + this.ratio);
  }

  tryWithdraw(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  available(): number {
    this.refill();
    return this.tokens;
  }
}

// ── Rate limiting (RF-EDGE-07) ───────────────────────────────────────────────

/** Token bucket por clave (IP o usuario) con limpieza de claves inactivas. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly rps: number,
    private readonly burst: number,
    private readonly clock: Clock,
    private readonly maxKeys = 50_000,
  ) {}

  take(key: string): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = this.clock.monotonicMs();
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.rps);
    b.at = now;
    this.buckets.delete(key);
    this.buckets.set(key, b); // reinserción ⇒ orden LRU
    if (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfterMs: Math.ceil(((1 - b.tokens) / this.rps) * 1000) };
  }
}

// ── Control de admisión (R-23) ───────────────────────────────────────────────

export interface AdmissionConfig {
  /** Concurrencia inicial permitida (peticiones en vuelo). */
  initial: number;
  min: number;
  max: number;
  /** Latencia objetivo: si la EWMA la supera, el límite baja (multiplicativo). */
  targetMs: number;
  /** Factor de reducción (0..1) aplicado como mucho una vez por `cooldownMs`. */
  decrease: number;
  cooldownMs: number;
  /** Peso de la EWMA de latencia (0..1]. */
  alpha: number;
  /**
   * Sin señales de sobrecarga durante este tiempo, el límite vuelve a `initial` (y la EWMA se olvida).
   * Bajo sobrecarga sostenida las señales llegan cada `cooldownMs`, así que el freno se mantiene.
   */
  recoverAfterMs: number;
}

/**
 * Límite de concurrencia adaptativo AIMD guiado por latencia (R-23: sin control de admisión el
 * sistema colapsaba a 300 RPS). Por cada éxito con EWMA ≤ objetivo el límite crece +1/límite
 * (≈ +1 por "ventana"); si la EWMA supera el objetivo o la petición vence su deadline, se multiplica por
 * `decrease`, con enfriamiento para no desplomarse por una sola ráfaga. Lo que excede el límite se
 * rechaza al instante con 503 + Retry-After: mejor rechazar barato que encolar hasta el timeout.
 */
export class AdaptiveLimiter {
  private limitValue: number;
  private inflightCount = 0;
  private ewma: number | null = null;
  private lastDecrease = Number.NEGATIVE_INFINITY;
  private rejectedCount = 0;

  constructor(
    private readonly cfg: AdmissionConfig,
    private readonly clock: Clock,
  ) {
    this.limitValue = Math.min(cfg.max, Math.max(cfg.min, cfg.initial));
  }

  tryAcquire(): boolean {
    // Tras una sobrecarga puntual (p. ej. un failover) no hay éxitos con los que crecer si el tráfico
    // cesa: sin esta regla la siguiente ráfaga sana se rechazaba casi entera (hallazgo de la demo).
    if (this.limitValue < this.cfg.initial && this.clock.monotonicMs() - this.lastDecrease >= this.cfg.recoverAfterMs) {
      this.limitValue = this.cfg.initial;
      this.ewma = null;
    }
    if (this.inflightCount >= Math.floor(this.limitValue)) {
      this.rejectedCount++;
      return false;
    }
    this.inflightCount++;
    return true;
  }

  /** `timedOut` = la petición venció su deadline (señal de sobrecarga; un 5xx rápido NO lo es). */
  release(latencyMs: number, timedOut: boolean): void {
    this.inflightCount = Math.max(0, this.inflightCount - 1);
    this.ewma = this.ewma === null ? latencyMs : this.ewma + this.cfg.alpha * (latencyMs - this.ewma);
    const now = this.clock.monotonicMs();
    if (timedOut || this.ewma > this.cfg.targetMs) {
      if (now - this.lastDecrease >= this.cfg.cooldownMs) {
        this.limitValue = Math.max(this.cfg.min, this.limitValue * this.cfg.decrease);
        this.lastDecrease = now;
      }
    } else {
      // Recuperación rápida: con latencia muy por debajo del objetivo el sistema está holgado y el
      // límite crece +1 por éxito (si no, +1/límite, AIMD clásico). Sin esto, volver de 40 a 200 tras
      // una sobrecarga costaba miles de peticiones y una ráfaga sana se rechazaba (hallazgo de la demo).
      const step = this.ewma < this.cfg.targetMs / 2 ? 1 : 1 / this.limitValue;
      this.limitValue = Math.min(this.cfg.max, this.limitValue + step);
    }
  }

  /** Retry-After sugerido al rechazar: el objetivo de latencia (tiempo típico en liberar hueco). */
  retryAfterMs(): number {
    return Math.max(100, Math.round(this.cfg.targetMs));
  }

  snapshot(): { limit: number; inflight: number; ewmaMs: number | null; rejected: number } {
    return {
      limit: Math.round(this.limitValue * 10) / 10,
      inflight: this.inflightCount,
      ewmaMs: this.ewma === null ? null : Math.round(this.ewma),
      rejected: this.rejectedCount,
    };
  }
}

// ── Balanceo (RF-EDGE-01) ────────────────────────────────────────────────────

export type Strategy = 'round_robin' | 'least_connections' | 'p2c';

export interface Balanceable {
  inflight: number;
  ewmaMs: number;
}

const load = (n: Balanceable): number => (n.inflight + 1) * Math.max(1, n.ewmaMs);

export class Balancer {
  private rr = 0;

  constructor(
    private readonly strategy: Strategy,
    private readonly rng: Rng,
  ) {}

  pick<T extends Balanceable>(nodes: T[]): T | null {
    if (nodes.length === 0) return null;
    if (nodes.length === 1) return nodes[0] as T;
    switch (this.strategy) {
      case 'round_robin':
        return nodes[this.rr++ % nodes.length] as T;
      case 'least_connections':
        return [...nodes].sort((a, b) => a.inflight - b.inflight || a.ewmaMs - b.ewmaMs)[0] as T;
      case 'p2c': {
        // Power of two choices: dos al azar, gana el de menor carga (inflight × latencia EWMA).
        const i = Math.floor(this.rng.next() * nodes.length);
        let j = Math.floor(this.rng.next() * (nodes.length - 1));
        if (j >= i) j++;
        const a = nodes[i] as T;
        const b = nodes[j] as T;
        return load(a) <= load(b) ? a : b;
      }
    }
  }
}
