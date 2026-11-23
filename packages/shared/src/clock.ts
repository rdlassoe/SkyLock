import { performance } from 'node:perf_hooks';

/**
 * Reloj inyectable (§10). `now()` es tiempo de pared (para timestamps visibles);
 * `monotonicMs()` es el que se usa para timeouts, leases y deadlines: nunca retrocede
 * aunque NTP ajuste el reloj del contenedor.
 */
export interface Clock {
  now(): number;
  monotonicMs(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonicMs: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

interface PendingTimer {
  at: number;
  seq: number;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

/**
 * Reloj manual para tests deterministas: `sleep` solo se resuelve cuando el test
 * avanza el tiempo con `advance`. Sin `setTimeout` reales → cero tests frágiles.
 */
export class FakeClock implements Clock {
  private wall: number;
  private mono = 0;
  private seq = 0;
  private timers: PendingTimer[] = [];

  constructor(startWallMs = 1_700_000_000_000) {
    this.wall = startWallMs;
  }

  now(): number {
    return this.wall;
  }

  monotonicMs(): number {
    return this.mono;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const timer: PendingTimer = { at: this.mono + Math.max(0, ms), seq: this.seq++, resolve, reject };
      this.timers.push(timer);
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter((t) => t !== timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }

  /** Avanza el tiempo disparando, en orden, cada timer vencido y dejando correr sus continuaciones. */
  async advance(ms: number): Promise<void> {
    const target = this.mono + ms;
    for (;;) {
      // Deja correr las continuaciones pendientes: pueden registrar nuevos sleeps antes del objetivo.
      await flush();
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.wall += next.at - this.mono;
      this.mono = next.at;
      next.resolve();
    }
    this.wall += target - this.mono;
    this.mono = target;
    await flush();
  }

  pendingTimers(): number {
    return this.timers.length;
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
