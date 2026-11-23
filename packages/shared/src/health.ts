import type { Clock } from './clock.js';

export interface CheckResult {
  ok: boolean;
  detail?: string;
}

export type HealthCheck = () => Promise<CheckResult>;

export interface HealthReport {
  status: 'ok' | 'degraded' | 'fail';
  checks: Record<string, { ok: boolean; detail?: string; latencyMs: number }>;
}

/**
 * live    → el proceso responde (nunca consulta dependencias).
 * startup → config + migraciones + listener listos (HEALTHCHECK de Docker, ADR-0002 D5).
 * ready   → dependencias críticas OK y no estamos apagándonos (usado por el edge para balancear).
 */
export class HealthRegistry {
  private readonly readyChecks = new Map<string, HealthCheck>();
  private started = false;
  private stopping = false;

  constructor(
    private readonly clock: Clock,
    private readonly checkTimeoutMs = 500,
  ) {}

  addReadyCheck(name: string, check: HealthCheck): void {
    this.readyChecks.set(name, check);
  }

  markStarted(): void {
    this.started = true;
  }

  markStopping(): void {
    this.stopping = true;
  }

  isStarted(): boolean {
    return this.started;
  }

  isStopping(): boolean {
    return this.stopping;
  }

  startup(): HealthReport {
    return {
      status: this.started ? 'ok' : 'fail',
      checks: { startup: { ok: this.started, latencyMs: 0, ...(this.started ? {} : { detail: 'booting' }) } },
    };
  }

  async ready(): Promise<HealthReport> {
    const checks: HealthReport['checks'] = {
      lifecycle: {
        ok: this.started && !this.stopping,
        latencyMs: 0,
        ...(this.stopping ? { detail: 'shutting down' } : !this.started ? { detail: 'booting' } : {}),
      },
    };
    await Promise.all(
      [...this.readyChecks].map(async ([name, check]) => {
        const t0 = this.clock.monotonicMs();
        let result: CheckResult;
        try {
          result = await withTimeout(check(), this.checkTimeoutMs);
        } catch (err) {
          result = { ok: false, detail: err instanceof Error ? err.message : String(err) };
        }
        checks[name] = { ...result, latencyMs: Math.round(this.clock.monotonicMs() - t0) };
      }),
    );
    const allOk = Object.values(checks).every((c) => c.ok);
    return { status: allOk ? 'ok' : 'fail', checks };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`check timeout after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
