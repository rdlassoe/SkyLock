import { useCallback, useMemo, useRef, useState } from 'react';
import { api, money, type ApiError, type Seat } from '../api';
import { useEventStream, usePolling, type StreamEvent } from '../hooks';
import { Badge, Card, ErrorBanner, fmtTime } from '../ui';

const SEAT_STYLE: Record<Seat['status'], string> = {
  AVAILABLE: 'bg-emerald-600/70 hover:bg-emerald-500 text-emerald-50',
  LOCKED: 'bg-amber-500/80 text-amber-950',
  SOLD: 'bg-rose-700/80 text-rose-100',
};

const SEAT_EVENTS = ['lock_acquired', 'lock_released', 'lock_expired', 'seat_sold'];
const MAX_SELECTION = 4;

let cachedToken: { token: string; sub: string; at: number } | null = null;
async function demoToken(): Promise<{ token: string; sub: string }> {
  if (cachedToken && Date.now() - cachedToken.at < 50 * 60_000) return cachedToken;
  const t = await api.demoToken();
  cachedToken = { ...t, at: Date.now() };
  return t;
}

/** Fila y columna a partir del número de asiento ("12C" → fila 12). */
function rowOf(s: Seat): string {
  return /^\d+/.exec(s.seatNumber)?.[0] ?? s.seatNumber;
}

export function SeatsView({ eventId, onTrace }: { eventId: string; onTrace: (txId: string) => void }) {
  const fetcher = useCallback((signal: AbortSignal) => api.seats(eventId, signal), [eventId]);
  const seats = usePolling(fetcher, 3000, [eventId]);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; txId?: string } | null>(null);
  const [feed, setFeed] = useState<StreamEvent[]>([]);
  const lastEventAt = useRef<number | null>(null);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      if (e.data.eventId !== eventId) return;
      lastEventAt.current = Date.now();
      seats.bump(); // refresco inmediato del mapa (< 500 ms tras el evento)
      setFeed((f) => [e, ...f].slice(0, 12));
    },
    [eventId, seats],
  );
  const { connected } = useEventStream(SEAT_EVENTS, onEvent);

  const zones = useMemo(() => {
    const byZone = new Map<string, Map<string, Seat[]>>();
    for (const s of seats.data?.seats ?? []) {
      const rows = byZone.get(s.zone) ?? new Map<string, Seat[]>();
      const r = rowOf(s);
      rows.set(r, [...(rows.get(r) ?? []), s]);
      byZone.set(s.zone, rows);
    }
    return [...byZone.entries()];
  }, [seats.data]);

  const counts = useMemo(() => {
    const c = { AVAILABLE: 0, LOCKED: 0, SOLD: 0 };
    for (const s of seats.data?.seats ?? []) c[s.status]++;
    return c;
  }, [seats.data]);

  const toggle = (s: Seat) => {
    if (s.status !== 'AVAILABLE') return;
    setSelected((sel) =>
      sel.includes(s.seatId)
        ? sel.filter((x) => x !== s.seatId)
        : sel.length >= MAX_SELECTION
          ? sel
          : [...sel, s.seatId],
    );
  };

  const reserve = async () => {
    setBusy(true);
    setResult(null);
    try {
      const { token } = await demoToken();
      const r = await api.reserve(token, eventId, selected);
      setResult({ ok: true, text: `${r.status} · ${money(r.totalCents)}`, txId: r.transactionId });
      setSelected([]);
    } catch (err) {
      const e = err as ApiError;
      setResult({ ok: false, text: `${e.status ?? ''} ${e.code ?? ''} — ${e.message}` });
    } finally {
      setBusy(false);
      seats.bump();
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card
        title={`Mapa de asientos · ${eventId}`}
        right={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={connected ? 'ok' : 'warn'}>{connected ? 'SSE en vivo' : 'SSE reconectando'}</Badge>
            {seats.data && (
              <span className="font-mono text-xs">
                réplica {seats.data.servedBy ?? '?'} · LSN {seats.data.appliedLsn}
              </span>
            )}
          </span>
        }
      >
        <ErrorBanner error={seats.error} what={`/v1/events/${eventId}/seats`} />
        <div className="mb-3 flex flex-wrap gap-3 text-xs text-slate-300">
          <span className="flex items-center gap-1">
            <span className="h-3 w-3 rounded-sm bg-emerald-600" /> libre ({counts.AVAILABLE})
          </span>
          <span className="flex items-center gap-1">
            <span className="h-3 w-3 rounded-sm bg-amber-500" /> bloqueado ({counts.LOCKED})
          </span>
          <span className="flex items-center gap-1">
            <span className="h-3 w-3 rounded-sm bg-rose-700" /> vendido ({counts.SOLD})
          </span>
          <span className="flex items-center gap-1">
            <span className="h-3 w-3 rounded-sm bg-sky-500" /> tu selección
          </span>
        </div>
        {zones.length === 0 && !seats.error && <p className="text-sm text-slate-400">Cargando…</p>}
        <div className="space-y-5 overflow-x-auto">
          {zones.map(([zone, rows]) => (
            <div key={zone}>
              <h3 className="mb-2 text-sm font-semibold text-slate-300">Zona {zone}</h3>
              <div className="space-y-1">
                {[...rows.entries()].map(([row, list]) => (
                  <div key={row} className="flex items-center gap-1">
                    <span className="w-6 text-right font-mono text-xs text-slate-500">{row}</span>
                    {list.map((s) => {
                      const isSel = selected.includes(s.seatId);
                      return (
                        <button
                          key={s.seatId}
                          type="button"
                          onClick={() => toggle(s)}
                          disabled={s.status !== 'AVAILABLE'}
                          aria-pressed={isSel}
                          aria-label={`Asiento ${s.seatNumber} zona ${zone}: ${s.status}`}
                          title={`${s.seatNumber} · ${s.status}${s.txId ? ` · tx ${s.txId.slice(0, 8)}` : ''}${s.expiresAt ? ` · expira ${fmtTime(s.expiresAt)}` : ''}`}
                          className={`h-7 w-7 shrink-0 rounded-sm font-mono text-[10px] transition-colors disabled:cursor-not-allowed ${isSel ? 'bg-sky-500 text-white' : SEAT_STYLE[s.status]}`}
                        >
                          {s.seatNumber.replace(/^\d+/, '')}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Card>

      <div className="space-y-4">
        <Card title="Reservar (usuario demo)">
          <p className="mb-2 text-sm text-slate-400">
            Selecciona hasta {MAX_SELECTION} asientos libres. La reserva recorre edge → booking (2PC) → seat-lock +
            billing.
          </p>
          <p className="mb-3 font-mono text-xs text-slate-300">
            {selected.length ? selected.map((s) => s.split(':').slice(1).join(':')).join(', ') : 'sin selección'}
          </p>
          <button
            type="button"
            disabled={busy || selected.length === 0}
            onClick={() => void reserve()}
            className="w-full rounded bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? 'Reservando…' : `Reservar ${selected.length || ''}`}
          </button>
          {result && (
            <div
              role="status"
              className={`mt-3 rounded px-3 py-2 text-sm ${result.ok ? 'bg-emerald-950/50 text-emerald-300' : 'bg-rose-950/50 text-rose-300'}`}
            >
              {result.text}
              {result.txId && (
                <button
                  type="button"
                  className="mt-1 block text-xs text-sky-300 underline"
                  onClick={() => onTrace(result.txId as string)}
                >
                  ver traza de {result.txId.slice(0, 8)}…
                </button>
              )}
            </div>
          )}
        </Card>
        <Card title="Eventos de asientos (SSE)">
          {feed.length === 0 ? (
            <p className="text-sm text-slate-500">Sin eventos todavía para este evento.</p>
          ) : (
            <ul className="space-y-1 font-mono text-xs" aria-live="polite">
              {feed.map((e) => (
                <li key={e.id} className="flex justify-between gap-2">
                  <span className="text-slate-500">{fmtTime(e.ts)}</span>
                  <span
                    className={
                      e.type === 'seat_sold'
                        ? 'text-rose-300'
                        : e.type === 'lock_acquired'
                          ? 'text-amber-300'
                          : 'text-emerald-300'
                    }
                  >
                    {e.type}
                  </span>
                  <span className="text-slate-400">
                    {((e.data.seatIds as string[] | undefined) ?? []).map((s) => s.split(':').pop()).join(',')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
