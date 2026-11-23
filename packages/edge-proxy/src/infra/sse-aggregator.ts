import type { Clock, DomainEvent, EventBus, Logger } from '@skylock/shared';
import { request } from 'undici';

/**
 * Agregador SSE (RF-EDGE-10): se suscribe a `/internal/stream` de cada servicio y re-emite sus
 * eventos en el bus del edge (que sirve `/v1/stream` al panel). Reconexión con backoff y
 * `Last-Event-ID` para no perder eventos durante cortes breves.
 */
export class SseAggregator {
  private stopped = false;
  private readonly controllers = new Set<AbortController>();
  readonly connected = new Map<string, boolean>();

  constructor(
    private readonly sources: string[],
    private readonly bus: EventBus,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  start(): void {
    for (const s of this.sources) void this.follow(s);
  }

  stop(): void {
    this.stopped = true;
    for (const c of this.controllers) c.abort();
  }

  private async follow(source: string): Promise<void> {
    let lastId: string | undefined;
    let backoff = 500;
    while (!this.stopped) {
      const ac = new AbortController();
      this.controllers.add(ac);
      try {
        const res = await request(`${source}/internal/stream`, {
          method: 'GET',
          headers: { accept: 'text/event-stream', ...(lastId ? { 'last-event-id': lastId } : {}) },
          signal: ac.signal,
          headersTimeout: 3000,
          bodyTimeout: 0, // stream largo: el keep-alive del servidor lo mantiene vivo
        });
        if (res.statusCode !== 200) throw new Error(`stream ${res.statusCode}`);
        this.connected.set(source, true);
        backoff = 500;
        let buf = '';
        for await (const chunk of res.body) {
          buf += (chunk as Buffer).toString('utf8');
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const data = frame
              .split('\n')
              .filter((l) => l.startsWith('data: '))
              .map((l) => l.slice(6))
              .join('\n');
            if (!data) continue;
            try {
              const e = JSON.parse(data) as DomainEvent;
              lastId = e.id;
              this.bus.relay(e);
            } catch (err) {
              this.logger.debug({ source, err: (err as Error).message }, 'malformed SSE frame');
            }
          }
        }
      } catch (err) {
        if (this.stopped) return;
        this.logger.debug({ source, err: (err as Error).message }, 'SSE source disconnected');
      } finally {
        this.controllers.delete(ac);
        this.connected.set(source, false);
      }
      await this.clock.sleep(backoff);
      backoff = Math.min(5000, backoff * 2);
    }
  }
}
