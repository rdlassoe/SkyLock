import type { Clock, Logger } from '@skylock/shared';
import type { ContainerTemplate, DockerOps, DockerPort } from './infra.js';

export interface HealObserver {
  healed(info: { container: string; group: string; action: 'recreated' | 'started'; afterMs: number }): void;
}

/**
 * Self-healing por reconciliación (RF-CHAOS-02): estado deseado = las réplicas (`replica-group`)
 * vistas al arrancar, con su spec guardada como plantilla. Cada `intervalMs`:
 *   - contenedor ausente  ⇒ se recrea desde la plantilla (mismo nombre, NODE_ID, volúmenes, red);
 *   - contenedor detenido más de `graceMs` ⇒ se arranca.
 * Los contenedores "retenidos" por un experimento en curso no se tocan: el experimento los
 * restaura en su rollback y la recuperación medida es la del sistema, no la del heal.
 */
export class SelfHealer {
  private readonly templates = new Map<string, { group: string; t: ContainerTemplate }>();
  private readonly held = new Map<string, number>();
  private readonly downSince = new Map<string, number>();
  private running = false;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly docker: DockerPort & DockerOps,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly projectLabel: string,
    private readonly intervalMs: number,
    private readonly graceMs: number,
    private readonly obs: HealObserver,
  ) {}

  hold(container: string): void {
    this.held.set(container, (this.held.get(container) ?? 0) + 1);
  }

  release(container: string): void {
    const n = (this.held.get(container) ?? 1) - 1;
    if (n <= 0) this.held.delete(container);
    else this.held.set(container, n);
    this.downSince.delete(container);
  }

  /** Captura/actualiza plantillas de las réplicas existentes. */
  async snapshotTemplates(): Promise<number> {
    const list = await this.docker.listProjectContainers(this.projectLabel);
    for (const c of list) {
      const group = c.labels['com.skylock.replica-group'];
      if (!group) continue;
      this.templates.set(c.name, { group, t: await this.docker.template(c.name) });
    }
    return this.templates.size;
  }

  desired(): string[] {
    return [...this.templates.keys()].sort();
  }

  start(): void {
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        await this.clock.sleep(this.intervalMs);
        if (!this.running) return;
        try {
          await this.reconcile();
        } catch (err) {
          this.logger.warn({ err: (err as Error).message }, 'self-heal reconcile failed');
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  async reconcile(): Promise<void> {
    const now = this.clock.monotonicMs();
    for (const [name, { group, t }] of this.templates) {
      if (this.held.has(name)) continue;
      const st = await this.docker.state(name);
      if (st.exists && (st.running || st.paused)) {
        this.downSince.delete(name);
        continue;
      }
      const since = this.downSince.get(name) ?? now;
      this.downSince.set(name, since);
      if (!st.exists) {
        await this.docker.recreate(t);
        this.downSince.delete(name);
        this.logger.warn({ container: name, group }, 'self-heal: container recreated from template');
        this.obs.healed({ container: name, group, action: 'recreated', afterMs: Math.round(now - since) });
      } else if (now - since >= this.graceMs) {
        await this.docker.start(name);
        this.downSince.delete(name);
        this.logger.warn({ container: name, group }, 'self-heal: stopped container started');
        this.obs.healed({ container: name, group, action: 'started', afterMs: Math.round(now - since) });
      }
    }
  }
}
