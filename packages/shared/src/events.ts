import type { FastifyInstance } from 'fastify';
import { v7 as uuidv7 } from 'uuid';
import type { Clock } from './clock.js';

export const DOMAIN_EVENT_TYPES = [
  'election_started',
  'leader_elected',
  'leader_stepped_down',
  'read_only_entered',
  'lock_acquired',
  'lock_released',
  'lock_expired',
  'seat_sold',
  'price_updated',
  'gossip_converged',
  'tx_phase',
  'billing_failover',
  'double_charge_prevented',
  'circuit_state_changed',
  'node_ejected',
  'chaos_started',
  'node_killed',
  'healed',
  'chaos_finished',
  'service_started',
  'service_stopping',
] as const;

export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];

export interface DomainEvent {
  id: string;
  type: DomainEventType;
  service: string;
  nodeId: string;
  ts: number;
  monotonicNs: string;
  traceId?: string;
  data: Record<string, unknown>;
}

type Listener = (e: DomainEvent) => void;

/** Bus en proceso + buffer circular para reanudar streams con `Last-Event-ID`. */
export class EventBus {
  private readonly listeners = new Set<Listener>();
  private readonly ring: DomainEvent[] = [];

  constructor(
    private readonly service: string,
    private readonly nodeId: string,
    private readonly clock: Clock,
    private readonly capacity = 500,
  ) {}

  private readonly seen = new Set<string>();

  publish(type: DomainEventType, data: Record<string, unknown> = {}, traceId?: string): DomainEvent {
    const event: DomainEvent = {
      id: uuidv7(),
      type,
      service: this.service,
      nodeId: this.nodeId,
      ts: this.clock.now(),
      monotonicNs: process.hrtime.bigint().toString(),
      ...(traceId ? { traceId } : {}),
      data,
    };
    this.ring.push(event);
    if (this.ring.length > this.capacity) this.ring.shift();
    for (const l of this.listeners) l(event);
    return event;
  }

  /** Re-emite un evento de OTRO servicio conservando su identidad (agregador del edge); deduplica por id. */
  relay(e: DomainEvent): boolean {
    if (this.seen.has(e.id)) return false;
    this.seen.add(e.id);
    if (this.seen.size > this.capacity * 4) this.seen.delete(this.seen.values().next().value as string);
    this.ring.push(e);
    if (this.ring.length > this.capacity) this.ring.shift();
    for (const l of this.listeners) l(e);
    return true;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Eventos posteriores a `lastId` (UUID v7 ordenable); si no se encuentra, todo el buffer. */
  since(lastId: string | undefined): DomainEvent[] {
    if (!lastId) return [];
    const idx = this.ring.findIndex((e) => e.id === lastId);
    return idx === -1 ? [...this.ring] : this.ring.slice(idx + 1);
  }

  subscriberCount(): number {
    return this.listeners.size;
  }
}

export function formatSse(e: DomainEvent): string {
  return `event: ${e.type}\nid: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`;
}

/**
 * Registra un endpoint SSE que emite los eventos del bus (keep-alive cada 15 s).
 *
 * Las respuestas SSE están "secuestradas" (hijack): `app.close()` las esperaría hasta agotar
 * SHUTDOWN_TIMEOUT_MS (5 s), porque el agregador del edge siempre está suscrito. Hallazgo F9: eso
 * alargaba cada `docker stop` a 5.4 s. En `preClose` se cierran todas; los clientes reconectan
 * solos (`retry: 2000`) contra otra réplica.
 */
export function registerSseRoute(app: FastifyInstance, path: string, bus: EventBus, keepAliveMs = 15000): void {
  const open = new Set<() => void>();
  app.addHook('preClose', (done) => {
    for (const end of [...open]) end();
    done();
  });
  app.get(path, (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-request-id': request.id,
    });
    res.write(`retry: 2000\n\n`);
    // ?types=a,b filtra por tipo de evento (el panel no necesita todo el tráfico).
    const q = (request.query as { types?: string } | undefined)?.types;
    const types = q ? new Set(q.split(',').map((t) => t.trim())) : null;
    const send = (e: DomainEvent): void => {
      if (!types || types.has(e.type)) res.write(formatSse(e));
    };
    const lastId = request.headers['last-event-id'];
    for (const e of bus.since(Array.isArray(lastId) ? lastId[0] : lastId)) send(e);
    const unsubscribe = bus.subscribe(send);
    const ka = setInterval(() => res.write(`: keep-alive\n\n`), keepAliveMs);
    const close = (): void => {
      clearInterval(ka);
      unsubscribe();
      open.delete(end);
    };
    const end = (): void => {
      close();
      res.end();
    };
    open.add(end);
    request.raw.on('close', close);
    res.on('error', close);
  });
}
