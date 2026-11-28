import { useCallback, useEffect, useRef, useState } from 'react';
import { api, money } from '../api';
import { useEventStream, usePolling, type StreamEvent } from '../hooks';
import { AnimatedNumber, Badge, Bar, Card, ErrorBanner, Icon, LineChart, Skeleton, Sparkline } from '../ui';

const HISTORY = 120;
const ZONE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee'];

/** Ticker de precios: precio derivado de la réplica que atiende (gossip LWW), con historia local. */
export function PricingView({ eventId }: { eventId: string }) {
  const fetcher = useCallback((signal: AbortSignal) => api.pricing(eventId, signal), [eventId]);
  const pricing = usePolling(fetcher, 1000, [eventId]);
  const history = useRef(new Map<string, { ts: number; v: number }[]>());
  const [, force] = useState(0);
  const [updates, setUpdates] = useState(0);
  const [focus, setFocus] = useState<string | null>(null);
  const [pulse, setPulse] = useState<Record<string, 'up' | 'down'>>({});

  useEffect(() => {
    history.current = new Map();
    setFocus(null);
  }, [eventId]);

  useEffect(() => {
    if (!pricing.data) return;
    const changes: Record<string, 'up' | 'down'> = {};
    for (const z of pricing.data.zones) {
      const h = history.current.get(z.zone) ?? [];
      const last = h[h.length - 1];
      if (last && last.v !== z.currentPrice) changes[z.zone] = z.currentPrice > last.v ? 'up' : 'down';
      h.push({ ts: Date.now(), v: z.currentPrice });
      if (h.length > HISTORY) h.shift();
      history.current.set(z.zone, h);
    }
    if (Object.keys(changes).length) {
      setPulse((p) => ({ ...p, ...changes }));
      setTimeout(
        () =>
          setPulse((p) => {
            const n = { ...p };
            for (const k of Object.keys(changes)) delete n[k];
            return n;
          }),
        1200,
      );
    }
    force((n) => n + 1);
  }, [pricing.data]);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      if (e.data.eventId !== eventId) return;
      setUpdates((n) => n + 1);
      pricing.bump();
    },
    [eventId, pricing],
  );
  const { connected } = useEventStream(['price_updated'], onEvent);

  const d = pricing.data;
  const zones = d?.zones ?? [];
  const focusZone = focus ?? zones[0]?.zone ?? null;
  const focusIdx = zones.findIndex((z) => z.zone === focusZone);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-medium">
          <Icon name="pricing" className="h-5 w-5 text-sky-300" /> Precios dinámicos · {eventId}
        </h2>
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone={connected ? 'ok' : 'warn'} live>
            {connected ? `${updates} actualizaciones` : 'reconectando'}
          </Badge>
          {d && (
            <Badge tone={d.stale ? 'warn' : 'info'}>
              {d.stale ? 'STALE (caché del edge)' : `réplica pricing-${d.nodeId}`}
            </Badge>
          )}
          {d?.converged !== undefined && (
            <Badge tone={d.converged ? 'ok' : 'warn'}>{d.converged ? 'gossip convergido' : 'convergiendo'}</Badge>
          )}
        </span>
      </div>
      <ErrorBanner error={pricing.error} what={`/v1/events/${eventId}/pricing`} />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {!d &&
          !pricing.error &&
          Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-44 w-full rounded-xl" />)}
        {zones.map((z, i) => {
          const h = history.current.get(z.zone) ?? [];
          const color = ZONE_COLORS[i % ZONE_COLORS.length] as string;
          const p = pulse[z.zone];
          const first = h[0]?.v ?? z.currentPrice;
          const change = first ? ((z.currentPrice - first) / first) * 100 : 0;
          const isFocus = z.zone === focusZone;
          return (
            <button
              key={z.zone}
              type="button"
              onClick={() => setFocus(z.zone)}
              aria-pressed={isFocus}
              className={`group relative animate-fade-in overflow-hidden rounded-xl border bg-slate-900/60 p-4 text-left transition hover:-translate-y-0.5 ${isFocus ? 'border-sky-500/60 shadow-lg shadow-sky-900/30' : 'border-slate-800 hover:border-slate-600'} ${p === 'up' ? 'ring-2 ring-rose-400/60' : p === 'down' ? 'ring-2 ring-emerald-400/60' : ''}`}
              style={{ animationDelay: `${i * 60}ms` }}
            >
              <div className="absolute inset-x-0 top-0 h-1" style={{ background: color }} />
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">Zona {z.zone}</span>
                <span
                  className={`font-mono text-xs ${change > 0 ? 'text-rose-300' : change < 0 ? 'text-emerald-300' : 'text-slate-500'}`}
                >
                  {change > 0 ? '▲' : change < 0 ? '▼' : '•'} {Math.abs(change).toFixed(1)}%
                </span>
              </div>
              <div
                className={`mt-1 font-mono text-2xl tabular-nums transition-colors ${p === 'up' ? 'text-rose-200' : p === 'down' ? 'text-emerald-200' : 'text-slate-100'}`}
              >
                <AnimatedNumber value={z.currentPrice} format={(v) => money(v)} />
              </div>
              <div className="text-xs text-slate-500">base {money(z.basePrice)}</div>
              <div className="my-2" style={{ color }}>
                <Sparkline
                  values={h.map((x) => x.v)}
                  width={220}
                  height={34}
                  label={`Historia de precio zona ${z.zone}`}
                />
              </div>
              <div className="space-y-1.5 text-[11px] text-slate-400">
                <div>
                  <div className="mb-0.5 flex justify-between">
                    <span>recargo</span>
                    <span className="font-mono text-slate-200">×{z.surge.toFixed(2)}</span>
                  </div>
                  <Bar
                    value={(z.surge - 1) / 1.5}
                    tone={z.surge > 1.5 ? 'bad' : z.surge > 1.1 ? 'warn' : 'ok'}
                    label="Recargo"
                  />
                </div>
                <div>
                  <div className="mb-0.5 flex justify-between">
                    <span>ocupación</span>
                    <span className="font-mono text-slate-200">{(z.occupancy * 100).toFixed(1)}%</span>
                  </div>
                  <Bar value={z.occupancy} tone="info" label="Ocupación" />
                </div>
                <div className="flex justify-between">
                  <span>demanda</span>
                  <span className="font-mono text-slate-200">{z.demand.toFixed(1)}</span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {focusZone && (
        <Card
          title={`Evolución · zona ${focusZone}`}
          right={<span className="text-xs">últimos {HISTORY} s · pasa el ratón por la gráfica</span>}
        >
          <LineChart
            points={history.current.get(focusZone) ?? []}
            label={`Evolución del precio de la zona ${focusZone}`}
            color={ZONE_COLORS[Math.max(0, focusIdx) % ZONE_COLORS.length]}
            height={180}
            format={(v) => money(v)}
            zero={false}
          />
          <p className="mt-3 text-xs text-slate-500">
            El precio no se replica: cada réplica lo deriva de registros LWW (base, ocupación, demanda por origen)
            difundidos por gossip (ADR-0004). Reserva asientos en «Asientos» y verás subir el recargo.
          </p>
        </Card>
      )}
    </div>
  );
}
