import { FakeClock } from '@skylock/shared';
import { describe, expect, it } from 'vitest';
import {
  FailoverController,
  type AliasPort,
  type BillingNodeStatus,
  type BillingProbe,
  type FailoverRecord,
} from './failover.js';

class FakeBilling implements BillingProbe {
  readonly nodes = new Map<number, BillingNodeStatus>([
    [1, { nodeId: 1, role: 'PRIMARY', epoch: 1, lastLsn: 10, solo: false }],
    [2, { nodeId: 2, role: 'PASSIVE', epoch: 1, lastLsn: 10, solo: false }],
  ]);
  readonly down = new Set<number>();
  readonly calls: string[] = [];
  async ready(n: number) {
    return !this.down.has(n);
  }
  async state(n: number) {
    return this.down.has(n) ? null : { ...(this.nodes.get(n) as BillingNodeStatus) };
  }
  async promote(n: number, epoch: number) {
    this.calls.push(`promote ${n} ${epoch}`);
    const s = this.nodes.get(n) as BillingNodeStatus;
    Object.assign(s, { role: 'PRIMARY', epoch, solo: true });
    return { ...s };
  }
  async demote(n: number, epoch: number) {
    this.calls.push(`demote ${n} ${epoch}`);
    Object.assign(this.nodes.get(n) as BillingNodeStatus, { role: 'PASSIVE', epoch });
  }
  async solo(n: number, epoch: number) {
    this.calls.push(`solo ${n} ${epoch}`);
  }
}

class FakeAlias implements AliasPort {
  members_ = new Set(['skylock-billing-primary', 'skylock-booking', 'skylock-edge']);
  async members() {
    return [...this.members_];
  }
  async connect(_n: string, c: string) {
    if (this.members_.has(c)) throw new Error('already connected');
    this.members_.add(c);
  }
  async disconnect(_n: string, c: string) {
    this.members_.delete(c);
  }
}

function setup() {
  const clock = new FakeClock(1_700_000_000_000);
  const billing = new FakeBilling();
  const alias = new FakeAlias();
  const failovers: FailoverRecord[] = [];
  const zombies: number[] = [];
  const ctl = new FailoverController(
    {
      nodes: [1, 2],
      containers: { 1: 'skylock-billing-primary', 2: 'skylock-billing-passive' },
      failureThreshold: 3,
      intervalMs: 500,
      probeTimeoutMs: 300,
      aliasNetwork: 'skylock-alias-net',
      alias: 'billing',
      reconcileEveryTicks: 4,
    },
    clock,
    billing,
    alias,
    {
      failover: (r) => failovers.push(r),
      zombieDemoted: (z) => zombies.push(z.node),
      soloDeclared: () => undefined,
      aliasMoved: () => undefined,
      warn: () => undefined,
    },
  );
  const tick = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await clock.advance(500);
      await ctl.tick();
    }
  };
  return { clock, billing, alias, ctl, failovers, zombies, tick };
}

describe('failover-controller de billing (RF-BILL-02)', () => {
  it('descubre al primario por rol+epoch, no por configuración', async () => {
    const { billing, ctl, tick } = setup();
    billing.nodes.set(1, { nodeId: 1, role: 'PASSIVE', epoch: 4, lastLsn: 9, solo: false });
    billing.nodes.set(2, { nodeId: 2, role: 'PRIMARY', epoch: 4, lastLsn: 9, solo: false });
    await tick();
    expect(ctl.status()).toMatchObject({ primaryNode: 2, epoch: 4 });
  });

  it('tras 3 fallos promueve al pasivo con epoch+1 y mueve el alias', async () => {
    const { billing, alias, ctl, failovers, tick } = setup();
    await tick();
    billing.down.add(1);
    await tick(2);
    expect(billing.calls).toEqual([]); // 2 fallos: aún no
    await tick();
    expect(billing.calls).toEqual(['promote 2 2']);
    expect(ctl.status()).toMatchObject({ primaryNode: 2, epoch: 2 });
    expect(alias.members_.has('skylock-billing-passive')).toBe(true);
    expect(alias.members_.has('skylock-billing-primary')).toBe(false);
    expect(alias.members_.has('skylock-booking')).toBe(true); // nunca toca contenedores ajenos
    expect(failovers[0]?.detectMs).toBeGreaterThanOrEqual(1000);
    expect(failovers[0]?.totalMs).toBeLessThan(5000);
  });

  it('un zombi que vuelve como PRIMARY con epoch viejo es degradado y no recupera el alias', async () => {
    const { billing, alias, zombies, tick } = setup();
    await tick();
    billing.down.add(1);
    await tick(3);
    billing.down.delete(1); // vuelve creyéndose PRIMARY (epoch 1)
    alias.members_.add('skylock-billing-primary'); // p. ej. `docker start` lo reconectó con su alias
    await tick();
    expect(billing.calls).toContain('demote 1 2');
    expect(zombies).toEqual([1]);
    await tick(4);
    expect(alias.members_.has('skylock-billing-primary')).toBe(false);
  });

  it('si cae el pasivo, declara al primario en modo solitario (una sola vez)', async () => {
    const { billing, tick } = setup();
    await tick();
    billing.down.add(2);
    await tick(5);
    expect(billing.calls.filter((c) => c.startsWith('solo'))).toEqual(['solo 1 1']);
  });

  it('sin candidato alcanzable no promueve a nadie', async () => {
    const { billing, ctl, tick } = setup();
    await tick();
    billing.down.add(1);
    billing.down.add(2);
    await tick(5);
    expect(billing.calls).toEqual([]);
    expect(ctl.status().primaryNode).toBe(1);
  });

  it('regresión F5: el primario conocido reinicia y vuelve PASSIVE (ambos PASSIVE) ⇒ se promueve a uno', async () => {
    const { billing, ctl, tick } = setup();
    await tick();
    expect(ctl.status().primaryNode).toBe(1);
    // docker compose recrea ambos contenedores: los dos arrancan PASSIVE y siguen "sanos".
    Object.assign(billing.nodes.get(1) as object, { role: 'PASSIVE', lastLsn: 10 });
    Object.assign(billing.nodes.get(2) as object, { role: 'PASSIVE', lastLsn: 12 });
    await tick(2);
    expect(billing.calls).toEqual(['promote 2 2']);
    expect(ctl.status()).toMatchObject({ primaryNode: 2, epoch: 2 });
  });

  it('reinicio total (ambos PASSIVE): promueve al de mayor lastLsn', async () => {
    const { billing, ctl, tick } = setup();
    billing.nodes.set(1, { nodeId: 1, role: 'PASSIVE', epoch: 3, lastLsn: 40, solo: false });
    billing.nodes.set(2, { nodeId: 2, role: 'PASSIVE', epoch: 3, lastLsn: 42, solo: false });
    await tick();
    expect(billing.calls).toEqual(['promote 2 4']);
    expect(ctl.status()).toMatchObject({ primaryNode: 2, epoch: 4 });
  });
});
