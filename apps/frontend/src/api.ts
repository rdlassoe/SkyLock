/** Cliente del panel: TODO dato viene del edge-proxy real vía /api (sin mocks, §6.7). */

export interface TopologyContainer {
  name: string;
  service: string;
  replicaGroup: string | null;
  nodeId: string | null;
  state: string;
  health: string;
  role: string | null;
  aliases: string[];
  chaosTarget: boolean;
  cpuNano: number | null;
}

export interface Topology {
  ts: number;
  containers: TopologyContainer[];
}

export interface Meta {
  service: string;
  version: string;
  nodeId: string;
  role: string;
  buildSha: string;
}

export interface Seat {
  seatId: string;
  seatNumber: string;
  zone: string;
  status: 'AVAILABLE' | 'LOCKED' | 'SOLD';
  txId: string | null;
  expiresAt: number | null;
}

export interface SeatMap {
  eventId: string;
  capacity: number;
  appliedLsn: number;
  servedBy?: string;
  seats: Seat[];
}

export interface ZonePrice {
  zone: string;
  basePrice: number;
  currentPrice: number;
  occupancy: number;
  demand: number;
  normalizedDemand: number;
  surge: number;
}

export interface PricingView {
  eventId: string;
  nodeId: string;
  stale: boolean;
  converged?: boolean;
  servedFrom?: string;
  zones: ZonePrice[];
}

export interface Phase {
  seq: number;
  phase: string;
  participant: string;
  startedAt: number;
  durationMs: number | null;
  outcome: string;
  httpStatus: number | null;
  detail: string | null;
}

export interface ReservationDetail {
  transactionId: string;
  state: string;
  eventId: string;
  seatIds: string[];
  amountCents: number;
  createdAt: number;
  durationMs: number | null;
  decision: string | null;
  reason: string | null;
  traceId: string;
  phases: Phase[];
}

export interface Upstream {
  upstream: string;
  node: string;
  ready: boolean;
  circuit: 'closed' | 'open' | 'half_open';
  ejected: boolean;
  inflight: number;
  ewmaLatencyMs: number;
  isLeader: boolean | null;
}

export interface Cluster {
  ts: number;
  seatLock: {
    leaderId: number | null;
    term: number;
    mode: string;
    nodes: { nodeId: number; role: string; term?: number; leaderId?: number | null; commitLsn?: number }[];
  };
  pricing: {
    converged: boolean;
    nodes: ({ nodeId: string; converged?: boolean; stale?: boolean; digestHash?: string; round?: number } | null)[];
  };
  billing: {
    primaryNode: number | null;
    epoch: number;
    nodes: { nodeId: number; role: string; epoch?: number; lastLsn?: number; solo?: boolean }[];
  };
  booking: { ready: boolean; indoubt: number; nonTerminalOlderThan30s: number | null; byState: Record<string, number> };
  edge: { retryBudgetTokens: number; upstreams: Upstream[] };
}

export interface RouteStats {
  count: number;
  errors5xx: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

export interface MetricsSummary {
  ts: number;
  reservations: RouteStats;
  seatsRead: RouteStats;
  pricingRead: RouteStats;
  retries: number;
  retriesBudgetExhausted: number;
  upstreamAttempts: number;
  clientRequests: number;
  rateLimited: number;
  staleServed: number;
  circuitsOpen: number;
  ejected: number;
  retryBudgetTokens: number;
  invariantViolations: number | null;
  bookingIndoubt: number | null;
  /** Control de admisión de reservas (R-23). */
  admission?: { enabled: boolean; limit?: number; inflight?: number; ewmaMs?: number | null; rejected?: number };
}

export interface Assertion {
  id: string;
  description: string;
  metric: string;
  op: string;
  threshold: number;
  unit?: string;
  observed?: number | null;
  pass?: boolean;
}

export interface Scenario {
  id: string;
  name: string;
  description: string;
  risk: string;
  durationMs: number;
  implementation: string;
  assertions: Assertion[];
}

export interface Experiment {
  experimentId: string;
  scenario: string;
  status: string;
  verdict: 'PASS' | 'FAIL' | null;
  startedAt: number;
  finishedAt: number | null;
  timeline: { type: string; monotonicMs: number; data: Record<string, unknown> }[];
  measurements: Record<string, number>;
  assertions: Assertion[];
  error: string | null;
  artifactPath: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

async function call<T>(
  method: string,
  path: string,
  opts: { signal?: AbortSignal; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    ...(opts.signal ? { signal: opts.signal } : {}),
    headers: {
      accept: 'application/json',
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null; // respuesta no JSON (p. ej. 502 de nginx)
  }
  if (!res.ok) {
    const p = (body ?? {}) as { detail?: string; title?: string; code?: string };
    throw new ApiError(res.status, p.detail ?? p.title ?? `${res.status} ${res.statusText}`, p.code ?? null);
  }
  return body as T;
}

export const api = {
  topology: (signal: AbortSignal) => call<Topology>('GET', '/v1/topology', { signal }),
  edgeMeta: (signal: AbortSignal) => call<Meta>('GET', '/v1/meta', { signal }),
  cluster: (signal: AbortSignal) => call<Cluster>('GET', '/v1/cluster', { signal }),
  metrics: (signal: AbortSignal) => call<MetricsSummary>('GET', '/v1/metrics/summary', { signal }),
  seats: (eventId: string, signal?: AbortSignal) =>
    call<SeatMap>('GET', `/v1/events/${encodeURIComponent(eventId)}/seats`, signal ? { signal } : {}),
  pricing: (eventId: string, signal?: AbortSignal) =>
    call<PricingView>('GET', `/v1/events/${encodeURIComponent(eventId)}/pricing`, signal ? { signal } : {}),
  reservation: (txId: string) => call<ReservationDetail>('GET', `/v1/reservations/${txId}`),
  demoToken: () => call<{ token: string; sub: string }>('POST', '/v1/auth/demo-token'),
  reserve: (token: string, eventId: string, seatIds: string[], idempotencyKey: string = crypto.randomUUID()) =>
    call<{ transactionId: string; status: string; totalCents: number }>('POST', '/v1/reservations', {
      body: { eventId, seatIds },
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey },
    }),
  scenarios: () => call<Scenario[]>('GET', '/v1/chaos/scenarios'),
  runChaos: (token: string, scenario: string) =>
    call<{ experimentId: string }>('POST', '/v1/chaos/run', {
      body: { scenario, params: {} },
      headers: { 'x-chaos-token': token },
    }),
  experiment: (id: string) => call<Experiment>('GET', `/v1/chaos/experiments/${id}`),
  experiments: () => call<Experiment[]>('GET', '/v1/chaos/experiments'),
};

export const money = (cents: number): string =>
  `$${(cents / 100).toLocaleString('es-CO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
