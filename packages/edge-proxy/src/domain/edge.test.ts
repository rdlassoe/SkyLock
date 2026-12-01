import { FakeClock, ProblemError, seededRng } from '@skylock/shared';
import { describe, expect, it } from 'vitest';
import { Forwarder, type ForwardConfig, type UpstreamNode, type UpstreamResponse } from './forwarder.js';
import { AdaptiveLimiter, Balancer, CircuitBreaker, RateLimiter, RetryBudget } from './resilience.js';

const cfg = (over: Partial<ForwardConfig> = {}): ForwardConfig => ({
  strategy: 'p2c',
  retryBaseMs: 100,
  retryCapMs: 2000,
  maxAttempts: 3,
  retryBudgetRatio: 0.5,
  circuit: {
    failureThreshold: 5,
    failureRate: 0.5,
    windowMs: 10_000,
    openMs: 5000,
    halfOpenProbes: 1,
    minimumRequests: 20,
  },
  outlierFailures: 3,
  ejectionBaseMs: 30_000,
  ejectionMaxMs: 300_000,
  ...over,
});

const ok: UpstreamResponse = { status: 200, headers: {}, body: { ok: true } };
const err503: UpstreamResponse = { status: 503, headers: {}, body: { code: 'INJECTED_FAULT' } };

/** Corre `p` avanzando el reloj falso hasta que se resuelva (para backoffs con FakeClock). */
async function drive<T>(clock: FakeClock, p: Promise<T>): Promise<T> {
  let done = false;
  const out = p.finally(() => (done = true));
  out.catch(() => undefined);
  for (let i = 0; i < 1000 && !done; i++) await clock.advance(10);
  return out;
}

describe('RNF-08 simulado: 30 % de errores, éxito ≥ 95 %, amplificación < 1.5×', () => {
  async function run(ratio: number) {
    const clock = new FakeClock();
    const rng = seededRng(11);
    const fw = new Forwarder(cfg({ retryBudgetRatio: ratio }), clock, rng);
    fw.addGroup('booking', { '1': 'http://booking' });
    let upstreamCalls = 0;
    let success = 0;
    const N = 2000;
    for (let i = 0; i < N; i++) {
      const r = await drive(
        clock,
        fw
          .forward({
            group: 'booking',
            route: 'POST /v1/reservations',
            idempotent: true,
            deadlineMs: 4000,
            maxAttemptMs: 2000,
            invoke: async () => {
              upstreamCalls++;
              return rng.next() < 0.3 ? err503 : ok;
            },
          })
          .catch(() => null),
      );
      if (r?.response.status === 200) success++;
      await clock.advance(10); // ~100 rps
    }
    return { successRate: success / N, amplification: upstreamCalls / N };
  }

  it('budget 0.5 (default SkyLock): éxito ≥ 95 % con amplificación < 1.5×', async () => {
    const r = await run(0.5);
    expect(r.successRate).toBeGreaterThanOrEqual(0.95);
    expect(r.amplification).toBeLessThan(1.5);
  });

  it('budget 0.1 (valor del prompt): la amplificación queda ≈ 1.1× pero el éxito NO alcanza 95 % (conflicto con RNF-08)', async () => {
    const r = await run(0.1);
    // cota ≈ 1 + ratio + (recarga mínima 1/s + 10 tokens iniciales)/N
    expect(r.amplification).toBeLessThan(1.2);
    expect(r.successRate).toBeLessThan(0.9);
  });
});

describe('retry storm acotado por el budget (CH-09)', () => {
  it('upstream 100 % caído ⇒ la amplificación queda ≈ 1 + ratio, no × maxAttempts', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(
      cfg({
        retryBudgetRatio: 0.5,
        circuit: {
          failureThreshold: 1e9,
          failureRate: 1,
          windowMs: 10_000,
          openMs: 5000,
          halfOpenProbes: 1,
          minimumRequests: 20,
        },
      }),
      clock,
      seededRng(3),
    );
    fw.addGroup('booking', { '1': 'http://b' });
    let calls = 0;
    const N = 1000;
    for (let i = 0; i < N; i++) {
      await drive(
        clock,
        fw.forward({
          group: 'booking',
          route: 'r',
          idempotent: true,
          deadlineMs: 4000,
          maxAttemptMs: 2000,
          invoke: async () => (calls++, err503),
        }),
      );
      await clock.advance(10);
    }
    expect(calls / N).toBeLessThan(1.6);
    expect(calls / N).toBeGreaterThan(1.3);
  });
});

describe('política de reenvío', () => {
  it('nunca reintenta una operación no idempotente (RF-EDGE-08)', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(1));
    fw.addGroup('booking', { '1': 'http://b' });
    let calls = 0;
    const r = await drive(
      clock,
      fw.forward({
        group: 'booking',
        route: 'r',
        idempotent: false,
        deadlineMs: 4000,
        maxAttemptMs: 2000,
        invoke: async () => (calls++, err503),
      }),
    );
    expect(calls).toBe(1);
    expect(r.response.status).toBe(503);
  });

  it('un fallo en una réplica se reintenta en OTRA réplica', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(5));
    fw.addGroup('pricing', { '1': 'http://p1', '2': 'http://p2', '3': 'http://p3' });
    const seen: string[] = [];
    const r = await drive(
      clock,
      fw.forward({
        group: 'pricing',
        route: 'r',
        idempotent: true,
        deadlineMs: 800,
        maxAttemptMs: 800,
        invoke: async (n) => {
          seen.push(n.id);
          return seen.length === 1 ? err503 : ok;
        },
      }),
    );
    expect(r.response.status).toBe(200);
    expect(new Set(seen).size).toBe(2);
  });

  it('reparte el deadline entre los intentos restantes (RF-EDGE-06)', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(2));
    fw.addGroup('pricing', { '1': 'a', '2': 'b', '3': 'c' });
    const timeouts: number[] = [];
    await drive(
      clock,
      fw
        .forward({
          group: 'pricing',
          route: 'r',
          idempotent: true,
          deadlineMs: 900,
          maxAttemptMs: 2000,
          invoke: async (_n, t) => (timeouts.push(t), err503),
        })
        .catch(() => null),
    );
    expect(timeouts[0]).toBe(300);
    for (const t of timeouts) expect(t).toBeLessThanOrEqual(900);
  });

  it('timeout de transporte ⇒ 504 tras agotar intentos; 4xx no se reintenta', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(2));
    fw.addGroup('g', { '1': 'a' });
    const timeoutErr = Object.assign(new Error('slow'), { name: 'TimeoutError' });
    await expect(
      drive(
        clock,
        fw.forward({
          group: 'g',
          route: 'r',
          idempotent: true,
          deadlineMs: 900,
          maxAttemptMs: 900,
          invoke: async () => {
            throw timeoutErr;
          },
        }),
      ),
    ).rejects.toMatchObject({ status: 504 });
    let calls = 0;
    const r = await drive(
      clock,
      fw.forward({
        group: 'g',
        route: 'r',
        idempotent: true,
        deadlineMs: 900,
        maxAttemptMs: 900,
        invoke: async () => (calls++, { status: 409, headers: {}, body: {} }),
      }),
    );
    expect([r.response.status, calls]).toEqual([409, 1]);
  });

  it('nodo expulsado por 3 health checks fallidos no recibe tráfico; expulsión con backoff exponencial', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(9));
    fw.addGroup('pricing', { '1': 'a', '2': 'b' });
    const n1 = fw.nodes('pricing')[0] as UpstreamNode;
    for (let i = 0; i < 3; i++) fw.recordHealth(n1, false);
    expect(fw.snapshot().find((s) => s.node === '1')).toMatchObject({ ejected: true, ejectedForMs: 30_000 });
    await clock.advance(31_000);
    for (let i = 0; i < 3; i++) fw.recordHealth(n1, false);
    expect(fw.snapshot().find((s) => s.node === '1')?.ejectedForMs).toBe(60_000);
  });
});

describe('circuit breaker (RF-EDGE-04)', () => {
  it('30 % de fallos no abre el circuito; 100 % sí; half_open con 1 sonda', async () => {
    const clock = new FakeClock();
    const changes: string[] = [];
    const cb = new CircuitBreaker(
      { failureThreshold: 5, failureRate: 0.5, windowMs: 10_000, openMs: 5000, halfOpenProbes: 1, minimumRequests: 20 },
      clock,
      (f, t) => changes.push(`${f}->${t}`),
    );
    for (let i = 0; i < 100; i++) {
      if (i % 10 < 3) cb.onFailure();
      else cb.onSuccess();
    }
    expect(cb.state).toBe('closed');
    for (let i = 0; i < 100; i++) cb.onFailure();
    expect(cb.state).toBe('open');
    expect(cb.canAttempt()).toBe(false);
    await clock.advance(5000);
    expect(cb.canAttempt()).toBe(true);
    cb.acquire();
    expect(cb.state).toBe('half_open');
    expect(cb.canAttempt()).toBe(false); // solo 1 sonda
    cb.onFailure();
    expect(cb.state).toBe('open');
    await clock.advance(5000);
    cb.acquire();
    cb.onSuccess();
    expect(cb.state).toBe('closed');
    expect(changes).toEqual([
      'closed->open',
      'open->half_open',
      'half_open->open',
      'open->half_open',
      'half_open->closed',
    ]);
  });

  it('un nodo sano con circuito abierto y EWMA alta recibe la sonda y su circuito se cierra', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(7));
    fw.addGroup('g', { '1': 'a', '2': 'b', '3': 'c' });
    const slow = fw.nodes('g')[2] as UpstreamNode;
    slow.ewmaMs = 2000; // latencia del experimento que abrió el circuito
    for (let i = 0; i < 25; i++) slow.circuit.onFailure();
    expect(slow.circuit.state).toBe('open');
    await clock.advance(5000); // vence el tiempo de circuito abierto
    const hits: string[] = [];
    for (let i = 0; i < 5; i++) {
      await fw.forward({
        group: 'g',
        route: 'r',
        idempotent: true,
        deadlineMs: 900,
        maxAttemptMs: 900,
        invoke: async (n) => (hits.push(n.id), ok),
      });
    }
    expect(hits[0]).toBe('3'); // la primera petición es la sonda
    expect(slow.circuit.state).toBe('closed');
    expect(slow.ewmaMs).toBeLessThan(100);
  });

  it('con todos los circuitos abiertos: 503 CIRCUIT_OPEN sin tocar el upstream', async () => {
    const clock = new FakeClock();
    const fw = new Forwarder(cfg(), clock, seededRng(4));
    fw.addGroup('g', { '1': 'a' });
    for (let i = 0; i < 25; i++) (fw.nodes('g')[0] as UpstreamNode).circuit.onFailure();
    let calls = 0;
    await expect(
      fw.forward({
        group: 'g',
        route: 'r',
        idempotent: true,
        deadlineMs: 900,
        maxAttemptMs: 900,
        invoke: async () => (calls++, ok),
      }),
    ).rejects.toMatchObject({ status: 503, code: 'CIRCUIT_OPEN' });
    expect(calls).toBe(0);
  });
});

describe('primitivas', () => {
  it('rate limiter: burst y luego ritmo sostenido, con Retry-After', async () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(20, 40, clock);
    const burst = Array.from({ length: 45 }, () => rl.take('u1'));
    expect(burst.filter((r) => r.ok)).toHaveLength(40);
    const denied = burst.find((r) => !r.ok);
    expect(denied && !denied.ok && denied.retryAfterMs).toBeGreaterThan(0);
    expect(rl.take('u2').ok).toBe(true); // otra clave, otro bucket
    await clock.advance(1000);
    expect(Array.from({ length: 25 }, () => rl.take('u1')).filter((r) => r.ok)).toHaveLength(20);
  });

  it('retry budget: sin depósitos se agota; cada petición aporta `ratio`', () => {
    const clock = new FakeClock();
    const b = new RetryBudget(0.5, clock, 50, 0);
    let n = 0;
    while (b.tryWithdraw()) n++;
    expect(n).toBe(10);
    for (let i = 0; i < 10; i++) b.deposit();
    expect(b.available()).toBeCloseTo(5);
  });

  it('p2c prefiere al nodo menos cargado', () => {
    const bal = new Balancer('p2c', seededRng(8));
    const nodes = [
      { id: 'a', inflight: 0, ewmaMs: 10 },
      { id: 'b', inflight: 20, ewmaMs: 10 },
      { id: 'c', inflight: 20, ewmaMs: 10 },
    ];
    const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 3000; i++) {
      const n = bal.pick(nodes);
      if (n) counts[n.id] = (counts[n.id] ?? 0) + 1;
    }
    expect((counts.a ?? 0) / 3000).toBeGreaterThan(0.6); // con p2c, a gana cada vez que sale en el par (≈2/3)
    expect(ProblemError).toBeDefined();
  });
});

describe('cuantiles desde buckets de histograma (panel de métricas)', () => {
  it('interpola dentro del bucket como histogram_quantile', async () => {
    const { quantileFromBuckets } = await import('../panel-routes.js');
    const b = [
      { le: 0.1, count: 50 },
      { le: 0.5, count: 90 },
      { le: 1, count: 100 },
      { le: Number.POSITIVE_INFINITY, count: 100 },
    ];
    expect(quantileFromBuckets(b, 0.5)).toBeCloseTo(0.1);
    expect(quantileFromBuckets(b, 0.95)).toBeCloseTo(0.75);
    expect(quantileFromBuckets([], 0.5)).toBeNull();
  });
});

describe('volumen mínimo del circuit breaker (hallazgo F9 / R-15)', () => {
  /** Fracción de ráfagas en las que un 30 % REAL de errores abre el circuito por azar. */
  function falseOpenRate(minimumRequests: number, trials = 2000): number {
    const rng = seededRng(42);
    let opened = 0;
    for (let t = 0; t < trials; t++) {
      const cb = new CircuitBreaker(
        { failureThreshold: 5, failureRate: 0.5, windowMs: 10_000, openMs: 5000, halfOpenProbes: 1, minimumRequests },
        new FakeClock(),
      );
      for (let i = 0; i < 420 && cb.state === 'closed'; i++) {
        if (rng.next() < 0.3) cb.onFailure();
        else cb.onSuccess();
      }
      if (cb.state !== 'closed') opened++;
    }
    return opened / trials;
  }

  it('con 20 peticiones mínimas un 30 % de errores abre el circuito en un % apreciable de ráfagas', () => {
    expect(falseOpenRate(20)).toBeGreaterThan(0.03);
  });

  it('con 50 (valor por defecto) las aperturas falsas caen por debajo del 1 %', () => {
    expect(falseOpenRate(50)).toBeLessThan(0.01);
  });
});

describe('control de admisión adaptativo (R-23)', () => {
  const admissionCfg = {
    initial: 10,
    min: 2,
    max: 50,
    targetMs: 300,
    decrease: 0.5,
    cooldownMs: 100,
    alpha: 1, // sin suavizado: cada muestra fija la EWMA (test determinista)
    recoverAfterMs: 5000,
  };

  it('rechaza lo que excede el límite y vuelve a admitir al liberar', () => {
    const lim = new AdaptiveLimiter(admissionCfg, new FakeClock());
    for (let i = 0; i < 10; i++) expect(lim.tryAcquire()).toBe(true);
    expect(lim.tryAcquire()).toBe(false);
    expect(lim.snapshot().rejected).toBe(1);
    lim.release(50, false);
    expect(lim.tryAcquire()).toBe(true);
  });

  it('con latencia muy baja recupera rápido (+1 por éxito); cerca del objetivo, +1/límite', () => {
    const fast = new AdaptiveLimiter(admissionCfg, new FakeClock());
    for (let i = 0; i < 20; i++) {
      fast.tryAcquire();
      fast.release(50, false); // 50 ms < objetivo/2 (150 ms)
    }
    expect(fast.snapshot().limit).toBe(30);
    const slow = new AdaptiveLimiter(admissionCfg, new FakeClock());
    for (let i = 0; i < 10; i++) {
      slow.tryAcquire();
      slow.release(250, false); // 250 ms: sano pero cerca del objetivo (300 ms)
    }
    expect(slow.snapshot().limit).toBeGreaterThan(10.9);
    expect(slow.snapshot().limit).toBeLessThan(11.1);
  });

  it('tras una sobrecarga puntual vuelve al límite inicial si no hay más señales en recoverAfterMs', async () => {
    const clock = new FakeClock();
    const lim = new AdaptiveLimiter(admissionCfg, clock);
    lim.tryAcquire();
    lim.release(900, false);
    expect(lim.snapshot().limit).toBe(5);
    await clock.advance(4999);
    lim.tryAcquire();
    expect(lim.snapshot().limit).toBe(5); // aún dentro de la ventana
    lim.release(10, false);
    await clock.advance(5000);
    expect(lim.tryAcquire()).toBe(true);
    expect(lim.snapshot().limit).toBe(10);
    expect(lim.snapshot().ewmaMs).toBeNull();
  });

  it('crece de forma aditiva con latencia sana y nunca supera el máximo', () => {
    const lim = new AdaptiveLimiter(admissionCfg, new FakeClock());
    for (let i = 0; i < 5000; i++) {
      lim.tryAcquire();
      lim.release(100, false);
    }
    expect(lim.snapshot().limit).toBe(50);
  });

  it('reduce multiplicativamente con latencia alta o timeouts, como mucho una vez por cooldown', async () => {
    const clock = new FakeClock();
    const lim = new AdaptiveLimiter(admissionCfg, clock);
    lim.tryAcquire();
    lim.release(900, false); // EWMA > objetivo ⇒ 10 × 0.5
    expect(lim.snapshot().limit).toBe(5);
    lim.tryAcquire();
    lim.release(900, false); // dentro del cooldown: no vuelve a bajar
    expect(lim.snapshot().limit).toBe(5);
    await clock.advance(100);
    lim.tryAcquire();
    lim.release(10, true); // un timeout también es señal de sobrecarga
    expect(lim.snapshot().limit).toBe(2.5);
    await clock.advance(100);
    lim.tryAcquire();
    lim.release(900, false);
    expect(lim.snapshot().limit).toBe(2); // acotado por el mínimo
  });

  it('bajo sobrecarga sostenida acota los admitidos en vuelo (el resto recibe 503 al instante)', async () => {
    const clock = new FakeClock();
    const lim = new AdaptiveLimiter(admissionCfg, clock);
    let admitted = 0;
    let rejected = 0;
    for (let tick = 0; tick < 50; tick++) {
      // 20 llegadas por tick contra un sistema lento (800 ms) que libera 2 por tick.
      for (let i = 0; i < 20; i++) {
        if (lim.tryAcquire()) admitted++;
        else rejected++;
      }
      await clock.advance(100);
      for (let i = 0; i < 2 && lim.snapshot().inflight > 0; i++) lim.release(800, false);
    }
    expect(lim.snapshot().limit).toBe(2);
    expect(lim.snapshot().inflight).toBeLessThanOrEqual(10);
    expect(rejected).toBeGreaterThan(admitted * 5);
  });
});
