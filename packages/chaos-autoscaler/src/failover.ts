import type { Clock } from '@skylock/shared';

export interface BillingNodeStatus {
  nodeId: number;
  role: 'PRIMARY' | 'PASSIVE';
  epoch: number;
  lastLsn: number;
  solo: boolean;
}

/** Acceso a los nodos de billing (HTTP directo por skylock-net, nunca por el alias). */
export interface BillingProbe {
  ready(node: number, timeoutMs: number): Promise<boolean>;
  state(node: number, timeoutMs: number): Promise<BillingNodeStatus | null>;
  promote(node: number, epoch: number, failoverStartedAt: number): Promise<BillingNodeStatus>;
  demote(node: number, epoch: number): Promise<void>;
  solo(node: number, epoch: number): Promise<void>;
}

/** Operaciones de red de Docker para mover el alias (ADR-0002 D2: red secundaria). */
export interface AliasPort {
  members(network: string): Promise<string[]>;
  connect(network: string, container: string, aliases: string[]): Promise<void>;
  disconnect(network: string, container: string): Promise<void>;
}

export interface FailoverConfig {
  nodes: number[];
  containers: Record<number, string>;
  failureThreshold: number;
  intervalMs: number;
  probeTimeoutMs: number;
  aliasNetwork: string;
  alias: string;
  reconcileEveryTicks: number;
}

export interface FailoverRecord {
  at: number;
  oldPrimary: number;
  newPrimary: number;
  epoch: number;
  detectMs: number;
  promoteMs: number;
  aliasMs: number;
  totalMs: number;
}

export interface FailoverObserver {
  failover(rec: FailoverRecord): void;
  zombieDemoted(info: { node: number; epoch: number; currentEpoch: number }): void;
  soloDeclared(info: { primary: number; passive: number; epoch: number }): void;
  aliasMoved(info: { to: string; removed: string[] }): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

/**
 * Failover-controller de billing (RF-BILL-02, ADR-0006 §3): juez ÚNICO de quién es primario.
 * Tras `failureThreshold` health checks fallidos promueve al pasivo con `epoch+1` y mueve el
 * alias `billing` vía Docker SDK. El epoch mayor cerca al primario anterior (fencing).
 */
export class FailoverController {
  primary: number | null = null;
  epoch = 0;
  private failures = 0;
  private firstFailureAt: number | null = null;
  private passiveFailures = 0;
  private ticks = 0;
  private aliasDirty = true;
  lastFailover: FailoverRecord | null = null;
  /** Instrumentación: duración de las fases del último tick (para diagnosticar detecciones lentas). */
  lastTick: Record<string, number> = {};
  private stopped = true;
  private abort = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly cfg: FailoverConfig,
    private readonly clock: Clock,
    private readonly probe: BillingProbe,
    private readonly alias: AliasPort,
    private readonly obs: FailoverObserver,
  ) {}

  start(): void {
    this.stopped = false;
    this.abort = new AbortController();
    this.loop = (async () => {
      while (!this.stopped) {
        try {
          await this.clock.sleep(this.cfg.intervalMs, this.abort.signal);
        } catch {
          return; // stop()
        }
        const t0 = this.clock.monotonicMs();
        try {
          await this.tick();
          const ms = this.clock.monotonicMs() - t0;
          this.lastTick.totalMs = Math.round(ms);
          if (ms > this.cfg.intervalMs * 2) this.obs.warn('slow failover tick', { ...this.lastTick });
        } catch (err) {
          this.obs.warn('failover tick failed', { err: (err as Error).message });
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort(new Error('stopped'));
    await this.loop;
  }

  status() {
    return {
      primaryNode: this.primary,
      primaryContainer: this.primary === null ? null : (this.cfg.containers[this.primary] ?? null),
      epoch: this.epoch,
      consecutiveFailures: this.failures,
      passiveFailures: this.passiveFailures,
      lastFailover: this.lastFailover,
      lastTick: this.lastTick,
    };
  }

  async tick(): Promise<void> {
    this.ticks++;
    if (this.primary === null) {
      await this.discover();
      if (this.primary === null) return;
    }
    const primary = this.primary;
    const tp = this.clock.monotonicMs();
    const ok = await this.probe.ready(primary, this.cfg.probeTimeoutMs).catch(() => false);
    this.lastTick = { probeMs: Math.round(this.clock.monotonicMs() - tp), ok: ok ? 1 : 0 };
    if (!ok) {
      this.failures++;
      this.firstFailureAt ??= this.clock.now() - this.cfg.intervalMs; // el fallo ocurrió dentro del intervalo previo
      if (this.failures >= this.cfg.failureThreshold) await this.failover(primary);
      return;
    }
    // Sano no basta: tiene que seguir siendo PRIMARY. Un nodo que reinicia vuelve PASSIVE (RF-BILL-08)
    // y su /health/ready da 200; sin este chequeo el controller creía tener primario (hallazgo F5).
    const st = await this.probe.state(primary, this.cfg.probeTimeoutMs).catch(() => null);
    if (st && st.role !== 'PRIMARY') {
      this.obs.warn('known primary is no longer PRIMARY; rediscovering', {
        node: primary,
        role: st.role,
        epoch: st.epoch,
      });
      this.primary = null;
      this.failures = 0;
      this.firstFailureAt = null;
      return;
    }
    this.failures = 0;
    this.firstFailureAt = null;
    const tw = this.clock.monotonicMs();
    await this.watchOthers(primary);
    this.lastTick.watchMs = Math.round(this.clock.monotonicMs() - tw);
    if (this.aliasDirty || this.ticks % this.cfg.reconcileEveryTicks === 0) {
      const ta = this.clock.monotonicMs();
      await this.reconcileAlias();
      this.lastTick.aliasMs = Math.round(this.clock.monotonicMs() - ta);
    }
  }

  /** Primario = nodo PRIMARY con mayor epoch. Si ambos son PASSIVE (reinicio total), promueve al más completo. */
  private async discover(): Promise<void> {
    const states = (
      await Promise.all(this.cfg.nodes.map((n) => this.probe.state(n, this.cfg.probeTimeoutMs).catch(() => null)))
    ).filter((s): s is BillingNodeStatus => s !== null);
    if (states.length === 0) return;
    this.epoch = Math.max(this.epoch, ...states.map((s) => s.epoch));
    const primaries = states.filter((s) => s.role === 'PRIMARY').sort((a, b) => b.epoch - a.epoch);
    if (primaries[0]) {
      this.primary = primaries[0].nodeId;
      this.aliasDirty = true;
      return;
    }
    if (states.length === this.cfg.nodes.length) {
      const best = [...states].sort((a, b) => b.lastLsn - a.lastLsn || a.nodeId - b.nodeId)[0] as BillingNodeStatus;
      const epoch = this.epoch + 1;
      await this.probe.promote(best.nodeId, epoch, this.clock.now());
      this.primary = best.nodeId;
      this.epoch = epoch;
      this.aliasDirty = true;
    }
  }

  private async failover(oldPrimary: number): Promise<void> {
    const t0 = this.firstFailureAt ?? this.clock.now();
    const tPromote = this.clock.now();
    const candidates = (
      await Promise.all(
        this.cfg.nodes
          .filter((n) => n !== oldPrimary)
          .map((n) => this.probe.state(n, this.cfg.probeTimeoutMs).catch(() => null)),
      )
    ).filter((s): s is BillingNodeStatus => s !== null);
    const best = candidates.sort((a, b) => b.lastLsn - a.lastLsn || a.nodeId - b.nodeId)[0];
    if (!best) {
      this.obs.warn('primary down and no candidate reachable; retrying', { oldPrimary });
      return;
    }
    const epoch = Math.max(this.epoch, best.epoch) + 1;
    await this.probe.promote(best.nodeId, epoch, t0);
    const tAlias = this.clock.now();
    this.primary = best.nodeId;
    this.epoch = epoch;
    this.failures = 0;
    this.firstFailureAt = null;
    this.passiveFailures = 0;
    await this.reconcileAlias();
    const done = this.clock.now();
    this.lastFailover = {
      at: done,
      oldPrimary,
      newPrimary: best.nodeId,
      epoch,
      detectMs: tPromote - t0,
      promoteMs: tAlias - tPromote,
      aliasMs: done - tAlias,
      totalMs: done - t0,
    };
    this.obs.failover(this.lastFailover);
  }

  /** Vigila al pasivo: caído ⇒ el primario pasa a modo solitario; PRIMARY con epoch viejo ⇒ zombi a degradar. */
  private async watchOthers(primary: number): Promise<void> {
    for (const n of this.cfg.nodes.filter((x) => x !== primary)) {
      const st = await this.probe.state(n, this.cfg.probeTimeoutMs).catch(() => null);
      if (!st) {
        this.passiveFailures++;
        if (this.passiveFailures === this.cfg.failureThreshold) {
          await this.probe.solo(primary, this.epoch);
          this.obs.soloDeclared({ primary, passive: n, epoch: this.epoch });
        }
        continue;
      }
      this.passiveFailures = 0;
      if (st.role === 'PRIMARY' && st.epoch < this.epoch) {
        await this.probe.demote(n, this.epoch);
        this.obs.zombieDemoted({ node: n, epoch: st.epoch, currentEpoch: this.epoch });
        this.aliasDirty = true;
      }
    }
  }

  /** Solo el primario actual tiene el alias; cualquier otro nodo de billing sale de la red de alias. */
  async reconcileAlias(): Promise<void> {
    if (this.primary === null) return;
    const want = this.cfg.containers[this.primary];
    if (!want) return;
    const billingContainers = new Set(Object.values(this.cfg.containers));
    const members = await this.alias.members(this.cfg.aliasNetwork);
    const removed: string[] = [];
    for (const m of members) {
      if (m !== want && billingContainers.has(m)) {
        await this.alias.disconnect(this.cfg.aliasNetwork, m).catch((err: unknown) =>
          this.obs.warn('alias disconnect failed (retrying next tick)', {
            container: m,
            err: (err as Error).message,
          }),
        );
        removed.push(m);
      }
    }
    let moved = removed.length > 0;
    if (!members.includes(want)) {
      await this.alias.connect(this.cfg.aliasNetwork, want, [this.cfg.alias]);
      moved = true;
    }
    this.aliasDirty = false;
    if (moved) this.obs.aliasMoved({ to: want, removed });
  }
}
