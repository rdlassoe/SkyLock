import { useCallback, useState } from 'react';
import { api } from '../api';
import { useEventStream, usePolling, type StreamEvent } from '../hooks';
import { Badge, Card, ErrorBanner, fmtTime, type Tone } from '../ui';

const ROLE_TONE: Record<string, Tone> = {
  LEADER: 'ok',
  PRIMARY: 'ok',
  FOLLOWER: 'info',
  PASSIVE: 'info',
  CANDIDATE: 'warn',
  READ_ONLY: 'warn',
};
const CLUSTER_EVENTS = [
  'election_started',
  'leader_elected',
  'leader_stepped_down',
  'read_only_entered',
  'gossip_converged',
  'billing_failover',
  'double_charge_prevented',
  'circuit_state_changed',
  'node_ejected',
  'healed',
  'node_killed',
  'service_started',
  'service_stopping',
];

function healthTone(state: string, health: string): Tone {
  if (state !== 'running') return 'bad';
  return health === 'healthy' ? 'ok' : health === 'starting' ? 'warn' : health === 'none' ? 'muted' : 'bad';
}

export function TopologyView() {
  const cluster = usePolling(api.cluster, 1000);
  const topo = usePolling(api.topology, 2000);
  const [log, setLog] = useState<StreamEvent[]>([]);
  const onEvent = useCallback(
    (e: StreamEvent) => {
      setLog((l) => [e, ...l].slice(0, 25));
      cluster.bump();
      topo.bump();
    },
    [cluster, topo],
  );
  const { connected } = useEventStream(CLUSTER_EVENTS, onEvent);
  const c = cluster.data;
  const containers = topo.data?.containers ?? [];

  return (
    <div className="space-y-4">
      <ErrorBanner error={cluster.error} what="/v1/cluster" />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Card
          title="seat-lock (Bully + quórum)"
          right={c ? <Badge tone={c.seatLock.mode === 'WRITABLE' ? 'ok' : 'warn'}>{c.seatLock.mode}</Badge> : undefined}
        >
          <p className="mb-2 text-xs text-slate-400">
            líder {c?.seatLock.leaderId ?? '—'} · término {c?.seatLock.term ?? '—'}
          </p>
          <ul className="space-y-1 text-sm">
            {c?.seatLock.nodes.map((n) => (
              <li key={n.nodeId} className="flex items-center justify-between gap-2">
                <span className="font-mono">seat-lock-{n.nodeId}</span>
                <Badge tone={ROLE_TONE[n.role] ?? 'bad'}>{n.role}</Badge>
                <span className="font-mono text-xs text-slate-400">LSN {n.commitLsn ?? '—'}</span>
              </li>
            ))}
          </ul>
        </Card>
        <Card
          title="pricing (gossip)"
          right={
            c ? (
              <Badge tone={c.pricing.converged ? 'ok' : 'warn'}>
                {c.pricing.converged ? 'convergido' : 'divergente'}
              </Badge>
            ) : undefined
          }
        >
          <ul className="space-y-1 text-sm">
            {c?.pricing.nodes.map((n, i) =>
              n ? (
                <li key={n.nodeId} className="flex items-center justify-between gap-2">
                  <span className="font-mono">pricing-{n.nodeId}</span>
                  <span className="font-mono text-xs text-sky-300">{n.digestHash?.slice(0, 8) ?? '—'}</span>
                  <span className="font-mono text-xs text-slate-400">r{n.round ?? '—'}</span>
                </li>
              ) : (
                <li key={`down-${i}`} className="flex items-center justify-between">
                  <span className="font-mono">pricing-{i + 1}</span>
                  <Badge tone="bad">inalcanzable</Badge>
                </li>
              ),
            )}
          </ul>
          <p className="mt-2 text-xs text-slate-500">Mismo digest en todas ⇒ estado convergido.</p>
        </Card>
        <Card
          title="billing (activo-pasivo)"
          right={c ? <span className="font-mono text-xs">epoch {c.billing.epoch}</span> : undefined}
        >
          <ul className="space-y-1 text-sm">
            {c?.billing.nodes.map((n) => (
              <li key={n.nodeId} className="flex items-center justify-between gap-2">
                <span className="font-mono">billing-{n.nodeId}</span>
                <Badge tone={ROLE_TONE[n.role] ?? 'bad'}>
                  {n.role}
                  {n.solo ? ' · solo' : ''}
                </Badge>
                <span className="font-mono text-xs text-slate-400">LSN {n.lastLsn ?? '—'}</span>
              </li>
            ))}
          </ul>
        </Card>
        <Card
          title="booking (2PC)"
          right={
            c ? (
              <Badge tone={c.booking.ready ? 'ok' : 'bad'}>{c.booking.ready ? 'listo' : 'no listo'}</Badge>
            ) : undefined
          }
        >
          <ul className="space-y-1 font-mono text-xs">
            {Object.entries(c?.booking.byState ?? {}).map(([k, v]) => (
              <li key={k} className="flex justify-between">
                <span className="text-slate-400">{k}</span>
                <span>{v}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-slate-400">
            in-doubt: <span className="font-mono">{c?.booking.indoubt ?? '—'}</span>
          </p>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
        <Card
          title="Upstreams del edge (p2c · circuit breaker · outlier ejection)"
          right={
            c ? (
              <span className="font-mono text-xs">retry budget {c.edge.retryBudgetTokens.toFixed(1)}</span>
            ) : undefined
          }
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Estado de cada nodo upstream visto por el edge</caption>
              <thead className="text-xs uppercase text-slate-400">
                <tr>
                  <th scope="col" className="px-2 py-1">
                    Upstream
                  </th>
                  <th scope="col" className="px-2 py-1">
                    Nodo
                  </th>
                  <th scope="col" className="px-2 py-1">
                    Circuito
                  </th>
                  <th scope="col" className="px-2 py-1">
                    Salud
                  </th>
                  <th scope="col" className="px-2 py-1 text-right">
                    EWMA
                  </th>
                  <th scope="col" className="px-2 py-1 text-right">
                    En vuelo
                  </th>
                </tr>
              </thead>
              <tbody>
                {c?.edge.upstreams.map((u) => (
                  <tr key={`${u.upstream}-${u.node}`} className="border-t border-slate-800">
                    <td className="px-2 py-1">{u.upstream}</td>
                    <td className="px-2 py-1 font-mono">
                      {u.node}
                      {u.isLeader ? ' ★' : ''}
                    </td>
                    <td className="px-2 py-1">
                      <Badge tone={u.circuit === 'closed' ? 'ok' : u.circuit === 'open' ? 'bad' : 'warn'}>
                        {u.circuit}
                      </Badge>
                    </td>
                    <td className="px-2 py-1">
                      {u.ejected ? (
                        <Badge tone="bad">expulsado</Badge>
                      ) : u.ready ? (
                        <Badge tone="ok">listo</Badge>
                      ) : (
                        <Badge tone="warn">no listo</Badge>
                      )}
                    </td>
                    <td className="px-2 py-1 text-right font-mono">{u.ewmaLatencyMs.toFixed(1)} ms</td>
                    <td className="px-2 py-1 text-right font-mono">{u.inflight}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <Card
          title="Eventos del clúster"
          right={<Badge tone={connected ? 'ok' : 'warn'}>{connected ? 'SSE en vivo' : 'reconectando'}</Badge>}
        >
          {log.length === 0 ? (
            <p className="text-sm text-slate-500">
              Sin eventos todavía (elecciones, failovers, circuitos, self-heal…).
            </p>
          ) : (
            <ul className="max-h-80 space-y-1 overflow-y-auto font-mono text-xs" aria-live="polite">
              {log.map((e) => (
                <li key={e.id} className="flex gap-2">
                  <span className="shrink-0 text-slate-500">{fmtTime(e.ts)}</span>
                  <span className="shrink-0 text-sky-300">
                    {e.service}-{e.nodeId}
                  </span>
                  <span className="truncate" title={JSON.stringify(e.data)}>
                    {e.type}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card
        title="Contenedores reales (Docker SDK)"
        right={`${containers.filter((x) => x.state === 'running' && x.health === 'healthy').length}/${containers.length} healthy`}
      >
        <ErrorBanner error={topo.error} what="/v1/topology" />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {containers.map((x) => (
            <div key={x.name} className="rounded border border-slate-800 bg-slate-950/50 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-xs">{x.name}</span>
                <Badge tone={healthTone(x.state, x.health)}>{x.state === 'running' ? x.health : x.state}</Badge>
              </div>
              <div className="mt-1 flex flex-wrap gap-1 text-[11px] text-slate-400">
                {x.role && <span>rol {x.role}</span>}
                {x.aliases.length > 0 && <span className="text-sky-300">alias {x.aliases.join(',')}</span>}
                {x.cpuNano ? <span className="text-amber-300">cpu {(x.cpuNano / 1e9).toFixed(2)}</span> : null}
                {x.chaosTarget && <span>· objetivo de caos</span>}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
