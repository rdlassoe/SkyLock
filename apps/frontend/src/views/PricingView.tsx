import { useCallback, useEffect, useRef, useState } from 'react';
import { api, money } from '../api';
import { useEventStream, usePolling, type StreamEvent } from '../hooks';
import { Badge, Card, ErrorBanner, Sparkline } from '../ui';

const HISTORY = 90;

/** Ticker de precios: precio derivado de la réplica que atiende (gossip LWW), con historia local. */
export function PricingView({ eventId }: { eventId: string }) {
  const fetcher = useCallback((signal: AbortSignal) => api.pricing(eventId, signal), [eventId]);
  const pricing = usePolling(fetcher, 1000, [eventId]);
  const history = useRef(new Map<string, number[]>());
  const [, force] = useState(0);
  const [updates, setUpdates] = useState(0);

  useEffect(() => {
    history.current = new Map();
  }, [eventId]);

  useEffect(() => {
    if (!pricing.data) return;
    for (const z of pricing.data.zones) {
      const h = history.current.get(z.zone) ?? [];
      h.push(z.currentPrice);
      if (h.length > HISTORY) h.shift();
      history.current.set(z.zone, h);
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
  return (
    <Card
      title={`Precios dinámicos · ${eventId}`}
      right={
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone={connected ? 'ok' : 'warn'}>
            {connected ? `SSE · ${updates} price_updated` : 'SSE reconectando'}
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
      }
    >
      <ErrorBanner error={pricing.error} what={`/v1/events/${eventId}/pricing`} />
      {!d && !pricing.error && <p className="text-sm text-slate-400">Cargando…</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Precio actual por zona</caption>
          <thead className="text-xs uppercase text-slate-400">
            <tr>
              <th scope="col" className="px-3 py-2">
                Zona
              </th>
              <th scope="col" className="px-3 py-2 text-right">
                Base
              </th>
              <th scope="col" className="px-3 py-2 text-right">
                Actual
              </th>
              <th scope="col" className="px-3 py-2 text-right">
                Surge
              </th>
              <th scope="col" className="px-3 py-2 text-right">
                Ocupación
              </th>
              <th scope="col" className="px-3 py-2 text-right">
                Demanda
              </th>
              <th scope="col" className="px-3 py-2">
                Últimos {HISTORY} s
              </th>
            </tr>
          </thead>
          <tbody>
            {d?.zones.map((z) => {
              const h = history.current.get(z.zone) ?? [];
              const prev = h.length > 1 ? (h[h.length - 2] ?? z.currentPrice) : z.currentPrice;
              const delta = z.currentPrice - prev;
              return (
                <tr key={z.zone} className="border-t border-slate-800">
                  <td className="px-3 py-2 font-semibold">{z.zone}</td>
                  <td className="px-3 py-2 text-right font-mono text-slate-400">{money(z.basePrice)}</td>
                  <td className="px-3 py-2 text-right font-mono text-lg tabular-nums">
                    {money(z.currentPrice)}{' '}
                    {delta !== 0 && (
                      <span className={delta > 0 ? 'text-xs text-rose-300' : 'text-xs text-emerald-300'}>
                        {delta > 0 ? '▲' : '▼'}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">×{z.surge.toFixed(2)}</td>
                  <td className="px-3 py-2 text-right font-mono">{(z.occupancy * 100).toFixed(1)} %</td>
                  <td className="px-3 py-2 text-right font-mono">{z.demand.toFixed(1)}</td>
                  <td className="px-3 py-2 text-sky-300">
                    <Sparkline values={h} label={`Historia de precio zona ${z.zone}`} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-slate-500">
        El precio no se replica: cada réplica lo deriva de registros LWW (base, ocupación, demanda por origen)
        difundidos por gossip (ADR-0004).
      </p>
    </Card>
  );
}
