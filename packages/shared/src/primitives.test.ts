import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeClock } from './clock.js';
import { ConfigError, baseConfigSchema, envPeerMap, envUrlList, loadConfig } from './config.js';
import { parseDeadline, remainingMs, outgoingHeaders, sanitizeId } from './context.js';
import { FaultInjector } from './faults.js';
import { ProblemError, problemType } from './problem.js';
import { randomInt, seededRng } from './rng.js';
import { safeEqual } from './security.js';
import { continueTrace, formatTraceparent, parseTraceparent } from './trace-context.js';

describe('FakeClock', () => {
  it('resuelve los sleeps en orden al avanzar', async () => {
    const clock = new FakeClock(0);
    const order: number[] = [];
    void clock.sleep(300).then(() => order.push(300));
    void clock.sleep(100).then(() => order.push(100));
    await clock.advance(200);
    expect(order).toEqual([100]);
    await clock.advance(100);
    expect(order).toEqual([100, 300]);
    expect(clock.now()).toBe(300);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('cancela un sleep con AbortSignal', async () => {
    const clock = new FakeClock(0);
    const ac = new AbortController();
    const p = clock.sleep(1000, ac.signal);
    ac.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(clock.pendingTimers()).toBe(0);
  });
});

describe('seededRng', () => {
  it('es determinista por semilla y está en [0,1)', () => {
    const a = seededRng(7);
    const b = seededRng(7);
    const xs = Array.from({ length: 100 }, () => a.next());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b.next()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    const r = seededRng(1);
    const ints = Array.from({ length: 1000 }, () => randomInt(r, 300, 600));
    expect(Math.min(...ints)).toBeGreaterThanOrEqual(300);
    expect(Math.max(...ints)).toBeLessThanOrEqual(600);
  });
});

describe('trace context (W3C)', () => {
  const hex = (n: number) => 'a'.repeat(n * 2);

  it('continúa una traza válida con un span nuevo', () => {
    const incoming = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const t = continueTrace(incoming, hex);
    expect(t.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(t.parentSpanId).toBe('00f067aa0ba902b7');
    expect(t.spanId).toBe('aaaaaaaaaaaaaaaa');
    expect(t.sampled).toBe(true);
  });

  it('rechaza headers inválidos o con ids en cero y abre traza nueva', () => {
    expect(parseTraceparent('garbage')).toBeNull();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`)).toBeNull();
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    const t = continueTrace(undefined, hex);
    expect(t.parentSpanId).toBeNull();
    expect(t.traceId).toHaveLength(32);
  });

  it('formatea un traceparent parseable', () => {
    const s = formatTraceparent('4bf92f3577b34da6a3ce929d0e0e4736', '00f067aa0ba902b7', false);
    expect(parseTraceparent(s)).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentId: '00f067aa0ba902b7',
      sampled: false,
    });
  });
});

describe('deadline y propagación', () => {
  it('calcula el vencimiento y el presupuesto restante', async () => {
    const clock = new FakeClock(0);
    const deadlineAt = parseDeadline('4000', clock);
    expect(deadlineAt).toBe(4000);
    await clock.advance(1500);
    expect(remainingMs({ deadlineAt }, clock)).toBe(2500);
  });

  it('presupuesto ≤ 0 ⇒ 504 sin ejecutar trabajo', () => {
    expect(() => parseDeadline('0', new FakeClock())).toThrow(ProblemError);
    expect(() => parseDeadline('-5', new FakeClock())).toThrow(/Deadline/);
    expect(parseDeadline(undefined, new FakeClock())).toBeNull();
  });

  it('propaga request-id, correlación, traceparent y deadline restante', () => {
    const clock = new FakeClock(0);
    const h = outgoingHeaders(
      {
        requestId: 'r1',
        correlationId: 'c1',
        trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentSpanId: null, sampled: true },
        deadlineAt: 800,
        userId: 'u1',
      },
      clock,
    );
    expect(h).toEqual({
      'x-request-id': 'r1',
      'x-correlation-id': 'c1',
      traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
      'x-deadline-ms': '800',
      'x-user-id': 'u1',
    });
  });

  it('sanitiza ids entrantes', () => {
    expect(sanitizeId('0192f0a1-abc')).toBe('0192f0a1-abc');
    expect(sanitizeId('bad id\nwith newline')).toBeNull();
    expect(sanitizeId('x'.repeat(200))).toBeNull();
  });
});

describe('config', () => {
  const base = {
    SERVICE_NAME: 'seat-lock',
    NODE_ID: '1',
    PORT: '7001',
    CHAOS_TOKEN: 'change-me',
    ADMIN_TOKEN: 'change-me-admin',
  };

  it('aplica defaults y coerciones', () => {
    const c = loadConfig(baseConfigSchema, { ...base, FAULT_INJECTION_ENABLED: 'true', LOG_LEVEL: '' });
    expect(c.PORT).toBe(7001);
    expect(c.FAULT_INJECTION_ENABLED).toBe(true);
    expect(c.LOG_LEVEL).toBe('info');
    expect(c.SHUTDOWN_TIMEOUT_MS).toBe(5000);
  });

  it('falla rápido listando cada variable inválida', () => {
    expect(() => loadConfig(baseConfigSchema, { ...base, PORT: 'abc', CHAOS_TOKEN: 'x' })).toThrow(ConfigError);
    try {
      loadConfig(baseConfigSchema, { ...base, PORT: 'abc', CHAOS_TOKEN: 'x' });
    } catch (e) {
      expect((e as Error).message).toMatch(/PORT/);
      expect((e as Error).message).toMatch(/CHAOS_TOKEN/);
    }
  });

  it('parsea mapas de peers y listas de URLs', () => {
    const s = z.object({ PEERS: envPeerMap, URLS: envUrlList });
    expect(
      loadConfig(s, { PEERS: '2=http://toxiproxy:17012, 3=http://toxiproxy:17013', URLS: 'http://a:1, http://b:2' }),
    ).toEqual({
      PEERS: { '2': 'http://toxiproxy:17012', '3': 'http://toxiproxy:17013' },
      URLS: ['http://a:1', 'http://b:2'],
    });
    expect(() => loadConfig(s, { PEERS: 'nope', URLS: 'http://a:1' })).toThrow(/PEERS/);
  });
});

describe('FaultInjector', () => {
  it('aplica la tasa configurada, respeta rutas y expira por TTL', async () => {
    const clock = new FakeClock(0);
    const inj = new FaultInjector(clock, seededRng(3));
    inj.add({ mode: 'error', ratio: 0.3, status: 503, latencyMs: 0, routes: ['/v1/reservations*'], ttlMs: 5000 });
    let hits = 0;
    for (let i = 0; i < 2000; i++) if (inj.decide('/v1/reservations')) hits++;
    expect(hits / 2000).toBeGreaterThan(0.25);
    expect(hits / 2000).toBeLessThan(0.35);
    expect(inj.decide('/v1/other')).toBeNull();
    expect(inj.decide('/health/ready')).toBeNull();
    await clock.advance(5000);
    expect(inj.active()).toHaveLength(0);
    expect(inj.decide('/v1/reservations')).toBeNull();
  });

  it('hang retiene hasta la expiración del fallo', () => {
    const inj = new FaultInjector(new FakeClock(0), seededRng(1));
    inj.add({ mode: 'hang', ratio: 1, status: 503, latencyMs: 0, routes: [], ttlMs: 8000 });
    expect(inj.decide('/v1/x')).toMatchObject({ action: 'delay', ms: 8000 });
    expect(inj.decide('/internal/faults')).toBeNull();
  });
});

describe('problem+json y seguridad', () => {
  it('genera el body RFC 9457 con defaults de retryable', () => {
    const p = new ProblemError({ status: 409, code: 'SEAT_TAKEN', detail: 'Seat 14C is locked' });
    expect(p.toBody('/v1/locks', 'req-1')).toEqual({
      type: 'https://skylock/errors/seat-taken',
      title: 'Seat already locked',
      status: 409,
      detail: 'Seat 14C is locked',
      instance: '/v1/locks',
      requestId: 'req-1',
      code: 'SEAT_TAKEN',
      retryable: false,
      retryAfterMs: null,
    });
    expect(new ProblemError({ status: 503, code: 'NOT_ENOUGH_REPLICAS' }).retryable).toBe(true);
    expect(problemType('STALE_FENCING_TOKEN')).toBe('https://skylock/errors/stale-fencing-token');
  });

  it('compara tokens en tiempo constante', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
