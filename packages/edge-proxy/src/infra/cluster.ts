import type { HttpClient } from '@skylock/shared';
import type { EdgeConfig } from '../config.js';
import type { Forwarder } from '../domain/forwarder.js';

/** Vista agregada de todos los clústeres para el panel (GET /v1/cluster). Cada sonda con timeout corto. */
export async function clusterAggregate(http: HttpClient, config: EdgeConfig, fw: Forwarder, now: number) {
  const get = async <T>(url: string): Promise<T | null> => {
    try {
      const r = await http.request<T>({ method: 'GET', url, timeoutMs: 400 });
      return r.status === 200 ? r.body : null;
    } catch {
      return null; // nodo inalcanzable: aparece como null en el agregado
    }
  };
  const [seat, pricing, billing, bookingReady, bookingSummary] = await Promise.all([
    Promise.all(Object.entries(config.UPSTREAM_SEATLOCK).map(async ([id, u]) => ({ id, state: await get<Record<string, unknown>>(`${u}/v1/cluster/state`) }))),
    Promise.all(Object.entries(config.UPSTREAM_PRICING).map(async ([id, u]) => ({ id, state: await get<Record<string, unknown>>(`${u}/v1/gossip/state`) }))),
    Promise.all(Object.entries(config.UPSTREAM_BILLING_NODES).map(async ([id, u]) => ({ id, state: await get<Record<string, unknown>>(`${u}/v1/replication/state`) }))),
    get<{ status: string }>(`${config.UPSTREAM_BOOKING}/health/ready`),
    get<{ byState: Record<string, number>; nonTerminalOlderThan30s: number }>(`${config.UPSTREAM_BOOKING}/v1/audit/summary`),
  ]);
  const seatStates = seat.map((s) => s.state).filter((s): s is Record<string, unknown> => s !== null);
  const leaders = seatStates.filter((s) => s.role === 'LEADER');
  const billStates = billing.map((b) => b.state).filter((s): s is Record<string, unknown> => s !== null);
  const primary = billStates.filter((b) => b.role === 'PRIMARY').sort((a, b) => Number(b.epoch) - Number(a.epoch))[0];
  return {
    ts: now,
    seatLock: {
      leaderId: (leaders[0]?.nodeId as number | undefined) ?? null,
      term: Math.max(0, ...seatStates.map((s) => Number(s.term ?? 0))),
      mode: leaders.length === 1 ? 'WRITABLE' : seatStates.some((s) => s.role === 'READ_ONLY') ? 'READ_ONLY' : 'ELECTING',
      nodes: seat.map((s) => s.state ?? { nodeId: Number(s.id), role: 'UNREACHABLE' }),
    },
    pricing: {
      converged: pricing.every((p) => p.state?.converged === true),
      nodes: pricing.map((p) => p.state ?? { nodeId: p.id, reachable: false }),
    },
    billing: {
      primaryNode: (primary?.nodeId as number | undefined) ?? null,
      epoch: Math.max(0, ...billStates.map((b) => Number(b.epoch ?? 0))),
      nodes: billing.map((b) => b.state ?? { nodeId: Number(b.id), role: 'UNREACHABLE' }),
    },
    booking: {
      ready: bookingReady?.status === 'ok',
      indoubt: bookingSummary?.byState.UNKNOWN ?? 0,
      nonTerminalOlderThan30s: bookingSummary?.nonTerminalOlderThan30s ?? null,
      byState: bookingSummary?.byState ?? {},
    },
    edge: { retryBudgetTokens: Math.round(fw.budget.available() * 100) / 100, upstreams: fw.snapshot() },
  };
}
