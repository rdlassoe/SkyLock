import { FakeClock, ProblemError } from '@skylock/shared';
import { describe, expect, it } from 'vitest';
import { Coordinator, zoneOf } from './coordinator.js';
import {
  MemoryTxRepository,
  type Ack,
  type BillingPort,
  type BillingStatus,
  type PricingPort,
  type SeatLockPort,
  type SeatStatus,
  type Vote,
} from './ports.js';

type Mode = 'ok' | 'down' | 'permanent' | 'unknown';

/** seat-lock falso con estado real: un asiento tiene a lo sumo un dueño. */
class FakeSeatLock implements SeatLockPort {
  readonly seats = new Map<string, { txId: string | null; status: 'AVAILABLE' | 'LOCKED' | 'SOLD' }>();
  readonly txs = new Map<string, { seatIds: string[]; token: string; state: SeatStatus['state'] }>();
  lockMode: Mode = 'ok';
  confirmMode: Mode = 'ok';
  releaseMode: Mode = 'ok';
  isReady = true;
  private n = 0;
  calls: string[] = [];

  constructor(eventId: string, count: number) {
    for (let i = 1; i <= count; i++) this.seats.set(`${eventId}:A:${i}A`, { txId: null, status: 'AVAILABLE' });
  }
  ready() {
    return this.isReady;
  }
  async lock(_c: unknown, r: { txId: string; seatIds: string[] }): Promise<Vote> {
    this.calls.push(`lock ${r.txId}`);
    if (this.lockMode === 'down')
      return { ok: false, kind: 'unavailable', code: 'TIMEOUT', status: null, detail: 'down' };
    const prev = this.txs.get(r.txId);
    if (prev) return { ok: true, fencingToken: prev.token };
    if (r.seatIds.some((s) => this.seats.get(s)?.status !== 'AVAILABLE')) {
      return { ok: false, kind: 'rejected', code: 'SEAT_TAKEN', status: 409, detail: 'taken' };
    }
    const token = String(++this.n);
    this.txs.set(r.txId, { seatIds: r.seatIds, token, state: 'LOCKED' });
    for (const s of r.seatIds) this.seats.set(s, { txId: r.txId, status: 'LOCKED' });
    return { ok: true, fencingToken: token };
  }
  async confirm(txId: string, token: string): Promise<Ack> {
    this.calls.push(`confirm ${txId}`);
    if (this.confirmMode === 'down')
      return { ok: false, permanent: false, code: 'TIMEOUT', status: null, detail: 'down' };
    const t = this.txs.get(txId);
    if (!t || this.confirmMode === 'unknown')
      return { ok: false, permanent: false, code: 'UNKNOWN_TX', status: 404, detail: 'no lock' };
    if (t.token !== token || t.state === 'EXPIRED' || this.confirmMode === 'permanent') {
      return { ok: false, permanent: true, code: 'STALE_FENCING_TOKEN', status: 409, detail: 'lost' };
    }
    t.state = 'SOLD';
    for (const s of t.seatIds) this.seats.set(s, { txId, status: 'SOLD' });
    return { ok: true, status: 200 };
  }
  async renew(): Promise<Ack> {
    return { ok: true, status: 200 };
  }
  async release(txId: string): Promise<Ack> {
    this.calls.push(`release ${txId}`);
    if (this.releaseMode === 'down')
      return { ok: false, permanent: false, code: 'TIMEOUT', status: null, detail: 'down' };
    const t = this.txs.get(txId);
    if (t && t.state === 'LOCKED') {
      t.state = 'RELEASED';
      for (const s of t.seatIds) this.seats.set(s, { txId: null, status: 'AVAILABLE' });
    }
    return { ok: true, status: 200 };
  }
  async compensate(txId: string): Promise<Ack> {
    this.calls.push(`compensate ${txId}`);
    const t = this.txs.get(txId);
    if (t && (t.state === 'SOLD' || t.state === 'LOCKED')) {
      t.state = 'COMPENSATED';
      for (const s of t.seatIds) this.seats.set(s, { txId: null, status: 'AVAILABLE' });
    }
    return { ok: true, status: 200 };
  }
  async status(txId: string): Promise<SeatStatus | null> {
    const t = this.txs.get(txId);
    return t ? { state: t.state, fencingToken: t.token } : { state: 'UNKNOWN_TX', fencingToken: null };
  }
  /** El reaper de seat-lock expira el lock (lease vencido). */
  expire(txId: string): void {
    const t = this.txs.get(txId);
    if (t && t.state === 'LOCKED') {
      t.state = 'EXPIRED';
      for (const s of t.seatIds) this.seats.set(s, { txId: null, status: 'AVAILABLE' });
    }
  }
  sold(): number {
    return [...this.seats.values()].filter((s) => s.status === 'SOLD').length;
  }
}

class FakeBilling implements BillingPort {
  readonly auths = new Map<string, { txId: string; amount: number; state: BillingStatus['state'] }>();
  authorizeMode: Mode = 'ok';
  captureMode: Mode = 'ok';
  /** Simula que el hold se creó pero la respuesta del prepare se perdió (timeout). */
  loseAuthorizeResponse = false;
  isReady = true;
  private n = 0;
  ready() {
    return this.isReady;
  }
  async authorize(_c: unknown, txId: string, amount: number): Promise<Vote> {
    if (this.authorizeMode === 'down')
      return { ok: false, kind: 'unavailable', code: 'INJECTED_FAULT', status: 500, detail: 'billing 500' };
    const prev = [...this.auths].find(([, a]) => a.txId === txId);
    const authId = prev?.[0] ?? `auth-${++this.n}`;
    if (!prev) this.auths.set(authId, { txId, amount, state: 'HELD' });
    if (this.loseAuthorizeResponse)
      return { ok: false, kind: 'unavailable', code: 'TIMEOUT', status: null, detail: 'response lost' };
    return { ok: true, authId };
  }
  async capture(authId: string): Promise<Ack & { receiptId?: string }> {
    if (this.captureMode === 'down')
      return { ok: false, permanent: false, code: 'TIMEOUT', status: null, detail: 'down' };
    const a = this.auths.get(authId);
    if (!a || a.state === 'EXPIRED' || a.state === 'VOIDED' || this.captureMode === 'permanent') {
      return { ok: false, permanent: true, code: 'HOLD_EXPIRED', status: 409, detail: 'expired' };
    }
    a.state = 'CAPTURED';
    return { ok: true, status: 200, receiptId: `rcpt-${authId}` };
  }
  async void(authId: string): Promise<Ack> {
    const a = this.auths.get(authId);
    if (a?.state === 'HELD') a.state = 'VOIDED';
    return { ok: true, status: 200 };
  }
  async refund(authId: string): Promise<Ack> {
    const a = this.auths.get(authId);
    if (a?.state === 'CAPTURED') a.state = 'REFUNDED';
    else if (a?.state === 'HELD') a.state = 'VOIDED';
    return { ok: true, status: 200 };
  }
  async status(txId: string): Promise<BillingStatus | null> {
    const e = [...this.auths].find(([, a]) => a.txId === txId);
    return e
      ? { state: e[1].state, authId: e[0], receiptId: null }
      : { state: 'UNKNOWN_TX', authId: null, receiptId: null };
  }
  captured(): number {
    return [...this.auths.values()].filter((a) => a.state === 'CAPTURED').length;
  }
  heldOrCaptured(): number {
    return [...this.auths.values()].filter((a) => a.state === 'CAPTURED' || a.state === 'HELD').length;
  }
}

const pricing: PricingPort = {
  quote: async (_c, _tx, _ev, zones) => ({
    totalCents: Object.values(zones).reduce((s, n) => s + n * 10_000, 0),
    perZone: { A: 10_000 },
  }),
};

function setup(seats = 10) {
  const clock = new FakeClock(1_700_000_000_000);
  const repo = new MemoryTxRepository();
  const seat = new FakeSeatLock('EV', seats);
  const billing = new FakeBilling();
  const indoubt: string[] = [];
  const coord = new Coordinator(
    {
      prepareTimeoutMs: 1500,
      commitTimeoutMs: 1000,
      reservationDeadlineMs: 4000,
      lockTtlMs: 10_000,
      pricingTimeoutMs: 300,
      recoveryAfterMs: 3000,
      quorumMode: 'all',
    },
    clock,
    repo,
    seat,
    billing,
    pricing,
    {
      transition: () => undefined,
      phase: () => undefined,
      indoubt: (t) => indoubt.push(t.id),
      compensation: () => undefined,
    },
  );
  const reserve = (key: string, seatIds: string[]) =>
    coord.reserve({ idempotencyKey: key, eventId: 'EV', seatIds, userId: 'u1' }, undefined);
  const recover = async () => {
    await clock.advance(3100);
    return coord.recoverOnce();
  };
  return { clock, repo, seat, billing, coord, reserve, recover, indoubt };
}

describe('2PC: camino feliz y atomicidad (RF-BOOK-01/08)', () => {
  it('COMMITTED: asiento vendido, cobro capturado, fases registradas en orden', async () => {
    const { reserve, seat, billing, repo } = setup();
    const { tx } = await reserve('k-1', ['EV:A:1A']);
    expect(tx).toMatchObject({
      state: 'COMMITTED',
      decision: 'COMMIT',
      amountCents: 10_000,
      seatPhase: 'COMMITTED',
      billingPhase: 'COMMITTED',
    });
    expect(seat.sold()).toBe(1);
    expect(billing.captured()).toBe(1);
    const phases = (await repo.logs(tx.id)).map((l) => `${l.phase}:${l.participant}`);
    expect(phases).toEqual([
      'pricing:pricing',
      'prepare:seat-lock',
      'prepare:billing',
      'decision:coordinator',
      'commit:seat-lock',
      'commit:billing',
    ]);
  });

  it('multi-asiento: o los 3 o ninguno', async () => {
    const { reserve, seat, billing } = setup();
    await reserve('k-a', ['EV:A:2A']);
    const { tx } = await reserve('k-b', ['EV:A:1A', 'EV:A:2A', 'EV:A:3A']);
    expect(tx).toMatchObject({ state: 'ABORTED', reason: 'SEATS_UNAVAILABLE' });
    expect(seat.seats.get('EV:A:1A')?.status).toBe('AVAILABLE');
    expect(seat.seats.get('EV:A:3A')?.status).toBe('AVAILABLE');
    expect(billing.captured()).toBe(1);
    expect(billing.heldOrCaptured()).toBe(1); // el hold del perdedor quedó anulado
  });

  it('20 contendientes por asiento: exactamente uno gana, nadie queda cobrado sin asiento', async () => {
    const { reserve, seat, billing } = setup(5);
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => reserve(`k-${i}`, [`EV:A:${(i % 5) + 1}A`])),
    );
    expect(results.filter((r) => r.tx.state === 'COMMITTED')).toHaveLength(5);
    expect(results.filter((r) => r.tx.state === 'ABORTED' && r.tx.reason === 'SEATS_UNAVAILABLE')).toHaveLength(95);
    expect(seat.sold()).toBe(5);
    expect(billing.captured()).toBe(5);
    expect(billing.heldOrCaptured()).toBe(5);
  });
});

describe('fallos en prepare (RF-BOOK-01, prueba obligatoria)', () => {
  it('billing responde 500 ⇒ ABORTED, 0 locks retenidos, 0 cobros', async () => {
    const { reserve, seat, billing } = setup();
    billing.authorizeMode = 'down';
    const { tx } = await reserve('k-p', ['EV:A:1A']);
    expect(tx).toMatchObject({ state: 'ABORTED', reason: 'DEPENDENCY_UNAVAILABLE', seatPhase: 'ABORTED' });
    expect(seat.seats.get('EV:A:1A')?.status).toBe('AVAILABLE');
    expect(billing.captured()).toBe(0);
  });

  it('respuesta de billing perdida (hold creado) ⇒ el abort lo descubre por txId y lo anula', async () => {
    const { reserve, billing } = setup();
    billing.loseAuthorizeResponse = true;
    const { tx } = await reserve('k-l', ['EV:A:1A']);
    expect(tx.state).toBe('ABORTED');
    expect([...billing.auths.values()].map((a) => a.state)).toEqual(['VOIDED']);
  });

  it('rechazo rápido sin crear transacción si un participante no está listo (RF-BOOK-09)', async () => {
    const { reserve, billing, repo } = setup();
    billing.isReady = false;
    await expect(reserve('k-r', ['EV:A:1A'])).rejects.toMatchObject({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      retryAfterMs: 1000,
    });
    expect(repo.rows.size).toBe(0);
  });
});

describe('fallos en commit y recovery (RF-BOOK-03/06)', () => {
  it('capture falla transitoriamente ⇒ queda COMMITTING y el recovery la completa', async () => {
    const { reserve, billing, recover, seat } = setup();
    billing.captureMode = 'down';
    const { tx } = await reserve('k-c', ['EV:A:1A']);
    expect(tx).toMatchObject({ state: 'COMMITTING', seatPhase: 'COMMITTED', billingPhase: 'PREPARED' });
    billing.captureMode = 'ok';
    const r = await recover();
    expect(r.committed).toBe(1);
    expect(seat.sold()).toBe(1);
    expect(billing.captured()).toBe(1);
  });

  it('el lease del asiento venció antes del commit ⇒ saga de compensación: sin asiento vendido ni cobro capturado', async () => {
    const { reserve, seat, billing, recover, repo } = setup();
    seat.confirmMode = 'down';
    const { tx } = await reserve('k-x', ['EV:A:1A']);
    expect(tx.state).toBe('COMMITTING');
    seat.expire(tx.id); // el reaper de seat-lock liberó el lock
    seat.confirmMode = 'ok';
    const r = await recover();
    expect(r.compensated).toBe(1);
    const end = await repo.get(tx.id);
    expect(end).toMatchObject({ state: 'COMPENSATED' });
    expect(seat.sold()).toBe(0);
    expect(billing.captured()).toBe(0);
    expect([...billing.auths.values()][0]?.state).toMatch(/REFUNDED|VOIDED/);
  });

  it('hold vencido en billing tras vender el asiento ⇒ compensa el asiento (SOLD → AVAILABLE)', async () => {
    const { reserve, seat, billing } = setup();
    billing.captureMode = 'permanent';
    const { tx } = await reserve('k-h', ['EV:A:1A']);
    expect(tx.state).toBe('COMPENSATED');
    expect(seat.seats.get('EV:A:1A')?.status).toBe('AVAILABLE');
    expect(seat.calls).toContain(`compensate ${tx.id}`);
    expect(billing.captured()).toBe(0);
  });

  it('participante que perdió la tx ⇒ UNKNOWN (in-doubt) y se resuelve por el log de los participantes', async () => {
    const { reserve, seat, recover, repo, indoubt } = setup();
    seat.confirmMode = 'unknown';
    const { tx } = await reserve('k-u', ['EV:A:1A']);
    expect(tx.state).toBe('UNKNOWN');
    expect(indoubt).toEqual([tx.id]);
    seat.confirmMode = 'ok';
    await recover();
    expect((await repo.get(tx.id))?.state).toMatch(/COMPENSATED/);
  });

  it('abort con seat-lock caído queda ABORTING y el recovery lo termina', async () => {
    const { reserve, seat, billing, recover } = setup();
    billing.authorizeMode = 'down';
    seat.releaseMode = 'down';
    const { tx } = await reserve('k-ab', ['EV:A:1A']);
    expect(tx.state).toBe('ABORTING');
    seat.releaseMode = 'ok';
    expect((await recover()).aborted).toBe(1);
    expect(seat.seats.get('EV:A:1A')?.status).toBe('AVAILABLE');
  });
});

describe('crash del coordinador (prueba obligatoria)', () => {
  it('tx en PREPARING con ambos participantes preparados ⇒ abort presunto libera y anula', async () => {
    const { seat, billing, repo, coord, clock, recover } = setup();
    // Estado que deja un `docker kill booking` justo tras enviar los prepare.
    const id = Coordinator.txIdFor('k-crash');
    await seat.lock(undefined, { txId: id, seatIds: ['EV:A:1A'] });
    await billing.authorize(undefined, id, 10_000);
    await repo.insert({
      id,
      idempotencyKey: 'k-crash',
      requestHash: 'h',
      correlationId: id,
      userId: null,
      eventId: 'EV',
      seatIds: ['EV:A:1A'],
      amountCents: 10_000,
      state: 'PREPARING',
      decision: null,
      reason: null,
      fencingToken: null,
      authId: null,
      receiptId: null,
      seatPhase: 'NONE',
      billingPhase: 'NONE',
      traceId: '',
      attempts: 0,
      createdAt: clock.now(),
      updatedAt: clock.now(),
      completedAt: null,
    });
    const r = await recover();
    expect(r.aborted).toBe(1);
    expect(seat.seats.get('EV:A:1A')?.status).toBe('AVAILABLE');
    expect([...billing.auths.values()][0]?.state).toBe('VOIDED');
    expect((await repo.get(id))?.reason).toBe('PRESUMED_ABORT');
    void coord;
  });

  it('tx en COMMITTING (decisión persistida) ⇒ el recovery completa el commit, nunca aborta', async () => {
    const { seat, billing, repo, clock, recover } = setup();
    const id = Coordinator.txIdFor('k-crash2');
    const v = await seat.lock(undefined, { txId: id, seatIds: ['EV:A:2A'] });
    const b = await billing.authorize(undefined, id, 10_000);
    await repo.insert({
      id,
      idempotencyKey: 'k-crash2',
      requestHash: 'h',
      correlationId: id,
      userId: null,
      eventId: 'EV',
      seatIds: ['EV:A:2A'],
      amountCents: 10_000,
      state: 'COMMITTING',
      decision: 'COMMIT',
      reason: null,
      fencingToken: v.ok ? (v.fencingToken ?? null) : null,
      authId: b.ok ? (b.authId ?? null) : null,
      receiptId: null,
      seatPhase: 'PREPARED',
      billingPhase: 'PREPARED',
      traceId: '',
      attempts: 0,
      createdAt: clock.now(),
      updatedAt: clock.now(),
      completedAt: null,
    });
    expect((await recover()).committed).toBe(1);
    expect(seat.sold()).toBe(1);
    expect(billing.captured()).toBe(1);
  });
});

describe('idempotencia end-to-end (RF-BOOK-05)', () => {
  it('misma key ⇒ misma transacción, sin segundo lock ni segundo cobro', async () => {
    const { reserve, billing, seat } = setup();
    const a = await reserve('same', ['EV:A:1A']);
    const b = await reserve('same', ['EV:A:1A']);
    expect(b).toEqual({ tx: a.tx, replay: true });
    expect(billing.auths.size).toBe(1);
    expect(seat.txs.size).toBe(1);
  });

  it('misma key con otros asientos ⇒ 409 IDEMPOTENCY_KEY_REUSE', async () => {
    const { reserve } = setup();
    await reserve('same2', ['EV:A:1A']);
    await expect(reserve('same2', ['EV:A:2A'])).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSE' });
  });

  it('asiento de otro evento ⇒ 400 sin crear transacción', async () => {
    const { reserve, repo } = setup();
    await expect(reserve('bad', ['OTHER:A:1A'])).rejects.toBeInstanceOf(ProblemError);
    expect(repo.rows.size).toBe(0);
    expect(zoneOf('EV', 'EV:VIP:12C')).toBe('VIP');
  });
});
