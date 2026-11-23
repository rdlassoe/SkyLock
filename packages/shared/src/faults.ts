import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Clock } from './clock.js';
import type { Rng } from './rng.js';

/** Contrato de `POST /internal/faults` (docs/openapi/common.yaml#/components/schemas/FaultSpec). */
export const faultSpecSchema = z
  .object({
    mode: z.enum(['error', 'latency', 'hang']),
    ratio: z.number().min(0).max(1),
    status: z.union([z.literal(500), z.literal(502), z.literal(503)]).default(503),
    latencyMs: z.number().int().min(0).max(30000).default(0),
    routes: z.array(z.string().min(1).max(200)).max(20).default([]),
    ttlMs: z.number().int().min(1000).max(120000),
  })
  .strict();

export type FaultSpec = z.infer<typeof faultSpecSchema>;

export interface ActiveFault extends FaultSpec {
  id: string;
  /** Tiempo de pared (para mostrar); la expiración real usa el reloj monotónico. */
  expiresAt: number;
  expiresAtMono: number;
}

export type FaultDecision =
  | { action: 'error'; status: 500 | 502 | 503; faultId: string }
  | { action: 'delay'; ms: number; faultId: string };

/** Rutas que jamás se ven afectadas: si no, un fallo podría impedir su propio rollback. */
const EXEMPT_PREFIXES = ['/health/', '/metrics', '/internal/faults'];

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/**
 * Inyección de fallos en proceso (ADR-0007 §3). Todo fallo tiene TTL obligatorio:
 * si el orquestador muere sin hacer rollback, el fallo expira solo.
 */
export class FaultInjector {
  private faults: (ActiveFault & { matchers: RegExp[] })[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly rng: Rng,
  ) {}

  add(spec: FaultSpec): ActiveFault {
    const fault = {
      ...spec,
      id: uuidv7(),
      expiresAt: this.clock.now() + spec.ttlMs,
      expiresAtMono: this.clock.monotonicMs() + spec.ttlMs,
      matchers: spec.routes.map(globToRegExp),
    };
    this.faults.push(fault);
    const { matchers: _m, ...publicFault } = fault;
    return publicFault;
  }

  clear(): number {
    const n = this.faults.length;
    this.faults = [];
    return n;
  }

  active(): ActiveFault[] {
    this.prune();
    return this.faults.map(({ matchers: _m, ...f }) => f);
  }

  decide(path: string): FaultDecision | null {
    if (EXEMPT_PREFIXES.some((p) => path === p || path.startsWith(p))) return null;
    this.prune();
    for (const f of this.faults) {
      if (f.matchers.length > 0 && !f.matchers.some((m) => m.test(path))) continue;
      if (this.rng.next() >= f.ratio) continue;
      if (f.mode === 'error') return { action: 'error', status: f.status, faultId: f.id };
      if (f.mode === 'latency') return { action: 'delay', ms: f.latencyMs, faultId: f.id };
      // hang: se retiene la petición hasta que expire el fallo (el cliente verá su propio timeout).
      return {
        action: 'delay',
        ms: Math.max(0, Math.floor(f.expiresAtMono - this.clock.monotonicMs())),
        faultId: f.id,
      };
    }
    return null;
  }

  private prune(): void {
    const now = this.clock.monotonicMs();
    this.faults = this.faults.filter((f) => f.expiresAtMono > now);
  }
}
