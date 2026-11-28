import { useCallback, useState } from 'react';
import { api, type Cluster, type TopologyContainer } from '../api';
import { useChangeFlash, useEventStream, usePolling, type StreamEvent } from '../hooks';
import { AnimatedNumber, Badge, Card, ErrorBanner, fmtTime, Icon, type Tone } from '../ui';

const ROLE_TONE: Record<string, Tone> = {
  LEADER: 'ok',
  PRIMARY: 'ok',
  FOLLOWER: 'info',
  PASSIVE: 'info',
  CANDIDATE: 'warn',
  READ_ONLY: 'warn',
};
const TONE_FILL: Record<Tone, { fill: string; stroke: string }> = {
  ok: { fill: '#064e3b', stroke: '#34d399' },
  info: { fill: '#0c4a6e', stroke: '#38bdf8' },
  warn: { fill: '#78350f', stroke: '#fbbf24' },
  bad: { fill: '#1f2937', stroke: '#f43f5e' },
  muted: { fill: '#1e293b', stroke: '#64748b' },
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
const EVENT_TONE: Record<string, string> = {
  leader_elected: 'text-emerald-300',
  healed: 'text-emerald-300',
  double_charge_prevented: 'text-emerald-300',
  node_killed: 'text-rose-300',
  node_ejected: 'text-rose-300',
  election_started: 'text-amber-300',
  read_only_entered: 'text-amber-300',
  billing_failover: 'text-amber-300',
  circuit_state_changed: 'text-amber-300',
};

function healthTone(state: string, health: string): Tone {
  if (state !== 'running') return 'bad';
  return health === 'healthy' ? 'ok' : health === 'starting' ? 'warn' : health === 'none' ? 'muted' : 'bad';
}

type NodeKey = string; // "seat-lock:1", "billing:2", "pricing:3", "booking", "edge"

interface DiagramNode {
  key: NodeKey;
  x: number;
  y: number;
  label: string;
  sub: string;
  tone: Tone;
  star?: boolean;
  down?: boolean;
}

/** Diagrama vivo del clúster: posiciones fijas, colores y flujos derivados de /v1/cluster. */
function ClusterDiagram({
  c,
  selected,
  onSelect,
  flashing,
}: {
  c: Cluster | null;
  selected: NodeKey | null;
  onSelect: (k: NodeKey) => void;
  flashing: Set<string>;
}) {
  const seatPos: Record<number, [number, number]> = { 1: [560, 70], 2: [700, 70], 3: [630, 165] };
  const billPos: Record<number, [number, number]> = { 1: [560, 338], 2: [700, 338] };
  const pricePos: Record<number, [number, number]> = { 1: [870, 120], 2: [930, 230], 3: [850, 300] };
  const edgePos: [number, number] = [150, 195];
  const bookPos: [number, number] = [350, 195];

  const seat = [1, 2, 3].map((id) => {
    const n = c?.seatLock.nodes.find((x) => x.nodeId === id);
    const role = n?.role ?? '—';
    const down = role === 'UNREACHABLE';
    return {
      key: `seat-lock:${id}`,
      x: seatPos[id]?.[0] ?? 0,
      y: seatPos[id]?.[1] ?? 0,
      label: `seat-lock-${id}`,
      sub: down ? 'caído' : role,
      tone: down ? 'bad' : (ROLE_TONE[role] ?? 'muted'),
      star: role === 'LEADER',
      down,
    } satisfies DiagramNode;
  });
  const bill = [1, 2].map((id) => {
    const n = c?.billing.nodes.find((x) => x.nodeId === id);
    const role = n?.role ?? '—';
    const down = role === 'UNREACHABLE' || (c !== null && !n);
    return {
      key: `billing:${id}`,
      x: billPos[id]?.[0] ?? 0,
      y: billPos[id]?.[1] ?? 0,
      label: `billing-${id}`,
      sub: down ? 'caído' : `${role}${n?.solo ? ' · solo' : ''}`,
      tone: down ? 'bad' : (ROLE_TONE[role] ?? 'muted'),
      star: role === 'PRIMARY',
      down,
    } satisfies DiagramNode;
  });
  const price = [1, 2, 3].map((id) => {
    const n = c?.pricing.nodes[id - 1] ?? null;
    const down = c !== null && n === null;
    return {
      key: `pricing:${id}`,
      x: pricePos[id]?.[0] ?? 0,
      y: pricePos[id]?.[1] ?? 0,
      label: `pricing-${id}`,
      sub: down ? 'caído' : (n?.digestHash?.slice(0, 6) ?? '—'),
      tone: down ? 'bad' : n?.converged === false ? 'warn' : 'info',
      down,
    } satisfies DiagramNode;
  });
  const booking: DiagramNode = {
    key: 'booking',
    x: bookPos[0],
    y: bookPos[1],
    label: 'booking',
    sub: c ? (c.booking.ready ? '2PC listo' : 'no listo') : '—',
    tone: c ? (c.booking.ready ? (c.booking.indoubt ? 'warn' : 'ok') : 'bad') : 'muted',
  };
  const edgeOpen = c?.edge.upstreams.some((u) => u.circuit !== 'closed') ?? false;
  const edge: DiagramNode = {
    key: 'edge',
    x: edgePos[0],
    y: edgePos[1],
    label: 'edge',
    sub: edgeOpen ? 'circuito abierto' : 'p2c + CB',
    tone: c ? (edgeOpen ? 'warn' : 'ok') : 'muted',
  };

  const leader = seat.find((s) => s.star && !s.down);
  const primary = bill.find((b) => b.star && !b.down);

  const link = (a: DiagramNode | [number, number], b: DiagramNode, cls: string, color: string, key: string) => {
    const [ax, ay] = Array.isArray(a) ? a : [a.x, a.y];
    return (
      <line
        key={key}
        x1={ax}
        y1={ay}
        x2={b.x}
        y2={b.y}
        stroke={color}
        strokeWidth={cls === 'flow' ? 2 : 1.5}
        className={b.down ? '' : cls}
        opacity={b.down ? 0.2 : 0.75}
      />
    );
  };

  const nodes: DiagramNode[] = [edge, booking, ...seat, ...bill, ...price];

  return (
    <svg viewBox="0 0 1000 400" className="h-auto w-full" role="img" aria-label="Diagrama del clúster SkyLock">
      {/* Agrupaciones */}
      {[
        {
          x: 495,
          y: 20,
          w: 270,
          h: 200,
          t: `seat-lock · término ${c?.seatLock.term ?? '—'}`,
          tone: c?.seatLock.mode === 'WRITABLE' ? '#34d399' : '#fbbf24',
        },
        { x: 495, y: 255, w: 270, h: 142, t: `billing · epoch ${c?.billing.epoch ?? '—'}`, tone: '#38bdf8' },
        {
          x: 795,
          y: 60,
          w: 190,
          h: 300,
          t: c?.pricing.converged ? 'pricing · convergido' : 'pricing · convergiendo',
          tone: c?.pricing.converged ? '#38bdf8' : '#fbbf24',
        },
      ].map((g) => (
        <g key={g.t.split(' ')[0]}>
          <rect
            x={g.x}
            y={g.y}
            width={g.w}
            height={g.h}
            rx="16"
            fill="#0f172a"
            fillOpacity=".5"
            stroke={g.tone}
            strokeOpacity=".25"
            strokeDasharray="4 6"
          />
          <text x={g.x + 12} y={g.y + 18} fontSize="12" fill={g.tone} opacity=".85">
            {g.t}
          </text>
        </g>
      ))}

      {/* Clientes → edge */}
      <line x1={20} y1={195} x2={edge.x} y2={edge.y} stroke="#64748b" strokeWidth="2" className="flow" />
      <text x={20} y={180} fontSize="11" fill="#64748b">
        clientes
      </text>

      {/* Peticiones */}
      {link(edge, booking, 'flow', '#38bdf8', 'e-b')}
      {leader ? link(booking, leader, 'flow', '#34d399', 'b-l') : null}
      {primary ? link(booking, primary, 'flow', '#a78bfa', 'b-p') : null}
      {/* Lecturas del edge (seguidores y pricing) */}
      {seat.map((s) => link(edge, s, 'flow-slow', '#334155', `e-${s.key}`))}
      {price.map((p) => (
        <path
          key={`e-${p.key}`}
          d={`M${edge.x},${edge.y} C ${edge.x + 150},${edge.y + 190} ${p.x - 300},${p.y + 120} ${p.x},${p.y}`}
          fill="none"
          stroke="#334155"
          strokeWidth="1.2"
          className={p.down ? '' : 'flow-slow'}
          opacity={p.down ? 0.15 : 0.6}
        />
      ))}
      {/* Heartbeats líder → seguidores */}
      {leader && seat.filter((s) => s !== leader).map((s) => link(leader, s, 'flow', '#34d399', `hb-${s.key}`))}
      {/* Replicación síncrona primario → pasivo */}
      {primary && bill.filter((b) => b !== primary).map((b) => link(primary, b, 'flow', '#a78bfa', `rep-${b.key}`))}
      {/* Gossip todos con todos */}
      {price.flatMap((a, i) =>
        price
          .slice(i + 1)
          .map((b) => (
            <line
              key={`g-${a.key}-${b.key}`}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              stroke="#38bdf8"
              strokeWidth="1.2"
              className={a.down || b.down ? '' : 'flow-slow'}
              opacity={a.down || b.down ? 0.15 : 0.55}
            />
          )),
      )}

      {/* Nodos */}
      {nodes.map((n) => {
        const col = TONE_FILL[n.tone];
        const isSel = selected === n.key;
        const r = n.key === 'edge' || n.key === 'booking' ? 34 : 27;
        return (
          <g
            key={`${n.key}-${n.star ? 's' : ''}`}
            transform={`translate(${n.x} ${n.y})`}
            onClick={() => onSelect(n.key)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSelect(n.key)}
            tabIndex={0}
            role="button"
            aria-label={`${n.label}: ${n.sub}`}
            className="cursor-pointer outline-none"
          >
            {(n.star || flashing.has(n.key)) && (
              <circle r={r + 8} fill="none" stroke={col.stroke} strokeWidth="2" opacity=".5" className="animate-glow" />
            )}
            {isSel && (
              <circle r={r + 5} fill="none" stroke="#e2e8f0" strokeWidth="2" strokeDasharray="4 4" className="flow" />
            )}
            <circle
              r={r}
              fill={col.fill}
              stroke={col.stroke}
              strokeWidth="2.5"
              className={flashing.has(n.key) ? 'animate-pop' : ''}
              style={{ transition: 'fill .5s, stroke .5s' }}
            />
            {n.down ? (
              <text textAnchor="middle" y="7" fontSize="22" fill="#f43f5e">
                ✕
              </text>
            ) : (
              <text textAnchor="middle" y="5" fontSize={r > 30 ? 13 : 11} fill="#e2e8f0" fontWeight="600">
                {n.label.replace(/^(seat-lock|billing|pricing)-/, '#')}
              </text>
            )}
            {n.star && !n.down && (
              <text textAnchor="middle" y={-r - 6} fontSize="16" fill="#fde047">
                ★
              </text>
            )}
            <text textAnchor="middle" y={r + 15} fontSize="11" fill="#cbd5e1">
              {n.label}
            </text>
            <text textAnchor="middle" y={r + 28} fontSize="10" fill={col.stroke} fontFamily="ui-monospace,monospace">
              {n.sub}
            </text>
          </g>
        );
      })}

      {/* Leyenda */}
      <g transform="translate(20 330)" fontSize="10" fill="#94a3b8">
        <line x1="0" y1="0" x2="26" y2="0" stroke="#34d399" strokeWidth="2" className="flow" />
        <text x="32" y="3">
          heartbeat / commit
        </text>
        <line x1="0" y1="16" x2="26" y2="16" stroke="#a78bfa" strokeWidth="2" className="flow" />
        <text x="32" y="19">
          replicación síncrona
        </text>
        <line x1="0" y1="32" x2="26" y2="32" stroke="#38bdf8" strokeWidth="1.5" className="flow-slow" />
        <text x="32" y="35">
          gossip / lecturas
        </text>
        <text x="0" y="52">
          ★ líder / primario · clic en un nodo para ver detalle
        </text>
      </g>
    </svg>
  );
}

function NodeDetail({
  k,
  c,
  containers,
  onClose,
}: {
  k: NodeKey;
  c: Cluster | null;
  containers: TopologyContainer[];
  onClose: () => void;
}) {
  const [svc, idStr] = k.split(':');
  const id = idStr ?? null;
  const rows: [string, string][] = [];
  if (c && svc === 'seat-lock') {
    const n = c.seatLock.nodes.find((x) => String(x.nodeId) === id);
    if (n)
      rows.push(
        ['rol', n.role],
        ['término', String(n.term ?? '—')],
        ['líder visto', String(n.leaderId ?? '—')],
        ['commit LSN', String(n.commitLsn ?? '—')],
      );
  } else if (c && svc === 'billing') {
    const n = c.billing.nodes.find((x) => String(x.nodeId) === id);
    if (n)
      rows.push(
        ['rol', n.role],
        ['epoch', String(n.epoch ?? '—')],
        ['último LSN', String(n.lastLsn ?? '—')],
        ['modo solitario', n.solo ? 'sí' : 'no'],
      );
  } else if (c && svc === 'pricing') {
    const n = c.pricing.nodes[Number(id) - 1];
    if (n)
      rows.push(
        ['digest', n.digestHash ?? '—'],
        ['ronda', String(n.round ?? '—')],
        ['convergido', n.converged ? 'sí' : 'no'],
        ['stale', n.stale ? 'sí' : 'no'],
      );
    else rows.push(['estado', 'inalcanzable']);
  } else if (c && svc === 'booking') {
    rows.push(['listo', c.booking.ready ? 'sí' : 'no'], ['in-doubt', String(c.booking.indoubt)]);
    for (const [st, v] of Object.entries(c.booking.byState)) rows.push([st, v.toLocaleString('es-CO')]);
  } else if (c && svc === 'edge') {
    rows.push(['retry budget', c.edge.retryBudgetTokens.toFixed(1)]);
    rows.push(['circuitos abiertos', String(c.edge.upstreams.filter((u) => u.circuit !== 'closed').length)]);
  }
  const ups = (c?.edge.upstreams ?? []).filter((u) => u.upstream === svc && (id === null || u.node === id));
  const cont =
    containers.find((x) => x.replicaGroup === svc && (id === null || x.nodeId === id)) ??
    containers.find((x) => x.service === svc || x.service === `${svc}-proxy`);

  return (
    <div className="animate-fade-in space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-mono text-sm font-semibold text-sky-200">{k.replace(':', '-')}</h3>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cerrar detalle"
          className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
        >
          <Icon name="x" />
        </button>
      </div>
      {cont && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge tone={healthTone(cont.state, cont.health)} live={cont.state === 'running'}>
            {cont.state === 'running' ? cont.health : cont.state}
          </Badge>
          <span className="font-mono text-slate-400">{cont.name}</span>
          {cont.aliases.length > 0 && <span className="text-sky-300">alias {cont.aliases.join(',')}</span>}
        </div>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-xs">
        {rows.map(([a, b]) => (
          <div key={a} className="contents">
            <dt className="text-slate-400">{a}</dt>
            <dd className="text-right">{b}</dd>
          </div>
        ))}
      </dl>
      {ups.length > 0 && (
        <div className="space-y-1">
          <div className="text-xs uppercase text-slate-500">visto por el edge</div>
          {ups.map((u) => (
            <div key={`${u.upstream}-${u.node}`} className="flex items-center justify-between gap-2 text-xs">
              <Badge tone={u.circuit === 'closed' ? 'ok' : u.circuit === 'open' ? 'bad' : 'warn'}>
                circuito {u.circuit}
              </Badge>
              <span className="font-mono text-slate-400">EWMA {u.ewmaLatencyMs.toFixed(1)} ms</span>
              <span className="font-mono text-slate-400">{u.inflight} en vuelo</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function TopologyView() {
  const cluster = usePolling(api.cluster, 1000);
  const topo = usePolling(api.topology, 2000);
  const [log, setLog] = useState<StreamEvent[]>([]);
  const [selected, setSelected] = useState<NodeKey | null>(null);
  const onEvent = useCallback(
    (e: StreamEvent) => {
      setLog((l) => [e, ...l].slice(0, 30));
      cluster.bump();
      topo.bump();
    },
    [cluster, topo],
  );
  const { connected } = useEventStream(CLUSTER_EVENTS, onEvent);
  const c = cluster.data;
  const containers = topo.data?.containers ?? [];

  // Destello al cambiar el rol de un nodo (elección, failover, caída).
  const flashing = useChangeFlash([
    ...(c?.seatLock.nodes ?? []).map((n) => [`seat-lock:${n.nodeId}`, n.role] as [string, string]),
    ...(c?.billing.nodes ?? []).map((n) => [`billing:${n.nodeId}`, n.role] as [string, string]),
    ...(c?.pricing.nodes ?? []).map((n, i) => [`pricing:${i + 1}`, n ? 'up' : 'down'] as [string, string]),
  ]);
  const healthy = containers.filter((x) => x.state === 'running' && x.health === 'healthy').length;

  return (
    <div className="space-y-4">
      <ErrorBanner error={cluster.error} what="/v1/cluster" />
      <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
        <Card
          title="Clúster en vivo"
          icon={<Icon name="topology" />}
          right={
            <span className="flex flex-wrap items-center gap-2">
              {c && <Badge tone={c.seatLock.mode === 'WRITABLE' ? 'ok' : 'warn'}>seat-lock {c.seatLock.mode}</Badge>}
              <Badge tone={connected ? 'ok' : 'warn'} live>
                {connected ? 'en vivo' : 'reconectando'}
              </Badge>
            </span>
          }
        >
          {!c && !cluster.error ? (
            <div className="skeleton h-80 w-full rounded-lg" />
          ) : (
            <ClusterDiagram
              c={c}
              selected={selected}
              onSelect={(k) => setSelected((s) => (s === k ? null : k))}
              flashing={flashing}
            />
          )}
        </Card>
        <div className="space-y-4">
          <Card title={selected ? 'Detalle del nodo' : 'Resumen'}>
            {selected ? (
              <NodeDetail k={selected} c={c} containers={containers} onClose={() => setSelected(null)} />
            ) : (
              <div className="grid grid-cols-2 gap-3 text-center">
                <div className="rounded-lg bg-slate-950/50 p-2">
                  <div className="text-[10px] uppercase text-slate-500">término</div>
                  <div className="font-mono text-xl text-emerald-300">
                    <AnimatedNumber value={c?.seatLock.term} />
                  </div>
                </div>
                <div className="rounded-lg bg-slate-950/50 p-2">
                  <div className="text-[10px] uppercase text-slate-500">epoch billing</div>
                  <div className="font-mono text-xl text-violet-300">
                    <AnimatedNumber value={c?.billing.epoch} />
                  </div>
                </div>
                <div className="rounded-lg bg-slate-950/50 p-2">
                  <div className="text-[10px] uppercase text-slate-500">confirmadas</div>
                  <div className="font-mono text-xl text-sky-300">
                    <AnimatedNumber
                      value={c?.booking.byState.COMMITTED ?? 0}
                      format={(v) => Math.round(v).toLocaleString('es-CO')}
                    />
                  </div>
                </div>
                <div className="rounded-lg bg-slate-950/50 p-2">
                  <div className="text-[10px] uppercase text-slate-500">contenedores</div>
                  <div
                    className={`font-mono text-xl ${healthy === containers.length ? 'text-emerald-300' : 'text-amber-300'}`}
                  >
                    {healthy}/{containers.length}
                  </div>
                </div>
                <p className="col-span-2 text-xs text-slate-500">
                  Haz clic en un nodo del diagrama para ver su estado.
                </p>
              </div>
            )}
          </Card>
          <Card title="Eventos del clúster" right={<span className="font-mono text-xs">{log.length}</span>}>
            {log.length === 0 ? (
              <p className="text-sm text-slate-500">
                Sin eventos todavía (elecciones, failovers, circuitos, self-heal…).
              </p>
            ) : (
              <ul className="max-h-72 space-y-1 overflow-y-auto font-mono text-xs scroll-thin" aria-live="polite">
                {log.map((e) => (
                  <li key={e.id} className="flex animate-slide-in gap-2">
                    <span className="shrink-0 text-slate-500">{fmtTime(e.ts)}</span>
                    <span className="shrink-0 text-sky-300">
                      {e.service}-{e.nodeId}
                    </span>
                    <span
                      className={`truncate ${EVENT_TONE[e.type] ?? 'text-slate-300'}`}
                      title={JSON.stringify(e.data)}
                    >
                      {e.type}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <Card
        title="Upstreams del edge (p2c · circuit breaker · outlier ejection)"
        right={
          c ? <span className="font-mono text-xs">retry budget {c.edge.retryBudgetTokens.toFixed(1)}</span> : undefined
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
                <th scope="col" className="px-2 py-1">
                  Latencia EWMA
                </th>
                <th scope="col" className="px-2 py-1 text-right">
                  En vuelo
                </th>
              </tr>
            </thead>
            <tbody>
              {c?.edge.upstreams.map((u) => (
                <tr
                  key={`${u.upstream}-${u.node}`}
                  onClick={() => setSelected(u.upstream === 'booking' ? 'booking' : `${u.upstream}:${u.node}`)}
                  className="cursor-pointer border-t border-slate-800 transition hover:bg-slate-800/40"
                >
                  <td className="px-2 py-1">{u.upstream}</td>
                  <td className="px-2 py-1 font-mono">
                    {u.node}
                    {u.isLeader ? <span className="text-yellow-300"> ★</span> : ''}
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
                  <td className="px-2 py-1">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-slate-800">
                        <div
                          className={`h-full rounded-full transition-all duration-700 ${u.ewmaLatencyMs > 200 ? 'bg-rose-400' : u.ewmaLatencyMs > 50 ? 'bg-amber-400' : 'bg-emerald-400'}`}
                          style={{ width: `${Math.min(100, (u.ewmaLatencyMs / 250) * 100)}%` }}
                        />
                      </div>
                      <span className="font-mono text-xs">{u.ewmaLatencyMs.toFixed(1)} ms</span>
                    </div>
                  </td>
                  <td className="px-2 py-1 text-right font-mono">{u.inflight}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Contenedores reales (Docker SDK)" right={`${healthy}/${containers.length} healthy`}>
        <ErrorBanner error={topo.error} what="/v1/topology" />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {containers.map((x) => (
            <div
              key={x.name}
              className="rounded-lg border border-slate-800 bg-slate-950/50 p-2 transition hover:-translate-y-0.5 hover:border-slate-700"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-xs">{x.name.replace(/^skylock-/, '')}</span>
                <Badge tone={healthTone(x.state, x.health)} live={x.state === 'running' && x.health === 'healthy'}>
                  {x.state === 'running' ? x.health : x.state}
                </Badge>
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
