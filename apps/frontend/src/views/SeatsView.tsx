import { useCallback, useMemo, useState, type CSSProperties } from 'react';
import { api, ApiError, money, type Seat } from '../api';
import { useChangeFlash, useEventStream, useNow, usePolling, type StreamEvent } from '../hooks';
import { AnimatedNumber, Badge, Bar, Card, ErrorBanner, fmtTime, Icon, Ring, Skeleton, useToast } from '../ui';

const SEAT_STYLE: Record<Seat['status'], string> = {
  AVAILABLE:
    'bg-gradient-to-b from-emerald-500/80 to-emerald-700/80 text-emerald-50 hover:from-emerald-400 hover:to-emerald-600 hover:-translate-y-0.5 hover:shadow-md hover:shadow-emerald-900/50',
  LOCKED: 'bg-gradient-to-b from-amber-400/90 to-amber-600/90 text-amber-950 animate-glow',
  SOLD: 'bg-gradient-to-b from-rose-600/80 to-rose-800/80 text-rose-100',
};
const FLASH_COLOR: Record<Seat['status'], string> = { AVAILABLE: '#34d399', LOCKED: '#fbbf24', SOLD: '#fb7185' };
const STATUS_ES: Record<Seat['status'], string> = { AVAILABLE: 'libre', LOCKED: 'bloqueado', SOLD: 'vendido' };

const SEAT_EVENTS = ['lock_acquired', 'lock_released', 'lock_expired', 'seat_sold'];
const MAX_SELECTION = 4;

const tokenCache: { token: string; sub: string; at: number }[] = [];
/** Tokens de usuarios demo (cada uno es un comprador distinto). Se reutilizan durante 50 min. */
async function demoTokens(n: number): Promise<string[]> {
  const fresh = tokenCache.filter((t) => Date.now() - t.at < 50 * 60_000);
  while (fresh.length < n) {
    const t = await api.demoToken();
    const entry = { ...t, at: Date.now() };
    fresh.push(entry);
    tokenCache.push(entry);
  }
  return fresh.slice(0, n).map((t) => t.token);
}

/** Fila a partir del número de asiento ("12C" → fila 12). */
function rowOf(s: Seat): string {
  return /^\d+/.exec(s.seatNumber)?.[0] ?? s.seatNumber;
}
const shortSeat = (id: string) => id.split(':').slice(1).join(':') || id;

interface SimResult {
  running: boolean;
  total: number;
  done: number;
  won: number;
  conflict: number;
  other: number;
  latencies: number[];
  winners: string[];
  retries: number;
  startedAt: number;
  elapsedMs: number;
}

function pct(list: number[], p: number): number {
  if (list.length === 0) return 0;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
}

export function SeatsView({ eventId, onTrace }: { eventId: string; onTrace: (txId: string) => void }) {
  const fetcher = useCallback((signal: AbortSignal) => api.seats(eventId, signal), [eventId]);
  const seats = usePolling(fetcher, 3000, [eventId]);
  const priceFetcher = useCallback((signal: AbortSignal) => api.pricing(eventId, signal), [eventId]);
  const pricing = usePolling(priceFetcher, 4000, [eventId]);
  const toast = useToast();
  const now = useNow(500);

  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [feed, setFeed] = useState<StreamEvent[]>([]);
  const [zoneFilter, setZoneFilter] = useState<string | null>(null);
  const [hover, setHover] = useState<{ seat: Seat; x: number; y: number } | null>(null);
  const [simSeats, setSimSeats] = useState(10);
  const [simBuyers, setSimBuyers] = useState(2);
  const [sim, setSim] = useState<SimResult | null>(null);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      if (e.data.eventId !== eventId) return;
      seats.bump(); // refresco inmediato del mapa (< 500 ms tras el evento)
      setFeed((f) => [e, ...f].slice(0, 14));
    },
    [eventId, seats],
  );
  const { connected } = useEventStream(SEAT_EVENTS, onEvent);

  const all = seats.data?.seats ?? [];
  const flashing = useChangeFlash(all.map((s) => [s.seatId, s.status]));
  const priceOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const z of pricing.data?.zones ?? []) m.set(z.zone, z.currentPrice);
    return m;
  }, [pricing.data]);

  const zones = useMemo(() => {
    const byZone = new Map<string, { rows: Map<string, Seat[]>; c: Record<Seat['status'], number> }>();
    for (const s of all) {
      const z = byZone.get(s.zone) ?? { rows: new Map<string, Seat[]>(), c: { AVAILABLE: 0, LOCKED: 0, SOLD: 0 } };
      const r = rowOf(s);
      z.rows.set(r, [...(z.rows.get(r) ?? []), s]);
      z.c[s.status]++;
      byZone.set(s.zone, z);
    }
    return [...byZone.entries()];
  }, [all]);

  const counts = useMemo(() => {
    const c = { AVAILABLE: 0, LOCKED: 0, SOLD: 0 };
    for (const s of all) c[s.status]++;
    return c;
  }, [all]);
  const total = all.length || 1;
  const seatById = useMemo(() => new Map(all.map((s) => [s.seatId, s])), [all]);
  const selTotal = selected.reduce((acc, id) => acc + (priceOf.get(seatById.get(id)?.zone ?? '') ?? 0), 0);

  const toggle = (s: Seat) => {
    if (s.status !== 'AVAILABLE') return;
    setSelected((sel) => {
      if (sel.includes(s.seatId)) return sel.filter((x) => x !== s.seatId);
      if (sel.length >= MAX_SELECTION) {
        toast({ tone: 'warn', title: `Máximo ${MAX_SELECTION} asientos por reserva` });
        return sel;
      }
      return [...sel, s.seatId];
    });
  };

  const pickRandom = () => {
    const free = all.filter((s) => s.status === 'AVAILABLE' && (!zoneFilter || s.zone === zoneFilter));
    const pick = [...free].sort(() => Math.random() - 0.5).slice(0, MAX_SELECTION);
    setSelected(pick.map((s) => s.seatId));
  };

  const reserve = async () => {
    setBusy(true);
    try {
      const [token] = await demoTokens(1);
      const r = await api.reserve(token as string, eventId, selected);
      toast({
        tone: 'ok',
        title: `Reserva ${r.status}`,
        body: `${selected.map(shortSeat).join(', ')} · ${money(r.totalCents)}`,
        action: { label: 'ver traza 2PC', onClick: () => onTrace(r.transactionId) },
      });
      setSelected([]);
    } catch (err) {
      const e = err as ApiError;
      toast({
        tone: e.status === 409 ? 'warn' : 'bad',
        title: e.status === 409 ? 'Alguien ganó ese asiento' : 'La reserva falló',
        body: `${e.status ?? ''} ${e.code ?? ''} — ${e.message}`,
      });
    } finally {
      setBusy(false);
      seats.bump();
    }
  };

  /**
   * Simulador de competencia: `simBuyers` compradores distintos piden a la vez cada uno de
   * `simSeats` asientos libres. El sistema debe dar exactamente un ganador por asiento.
   */
  const simulate = async () => {
    const free = all.filter((s) => s.status === 'AVAILABLE' && (!zoneFilter || s.zone === zoneFilter));
    const targets = [...free].sort(() => Math.random() - 0.5).slice(0, simSeats);
    if (targets.length === 0) {
      toast({ tone: 'warn', title: 'No quedan asientos libres', body: 'Prueba con otro evento o zona.' });
      return;
    }
    let tokens: string[];
    try {
      tokens = await demoTokens(simBuyers);
    } catch (err) {
      toast({ tone: 'bad', title: 'No se pudo obtener tokens demo', body: (err as Error).message });
      return;
    }
    const startedAt = Date.now();
    const state: SimResult = {
      running: true,
      total: targets.length * tokens.length,
      done: 0,
      won: 0,
      conflict: 0,
      other: 0,
      latencies: [],
      winners: [],
      retries: 0,
      startedAt,
      elapsedMs: 0,
    };
    setSim({ ...state });
    const jobs = targets.flatMap((seat) =>
      tokens.map(async (tok) => {
        const t0 = performance.now();
        // Cliente "bien educado": ante 503 (control de admisión) o 504 reintenta con la MISMA
        // Idempotency-Key hasta una respuesta definitiva, como haría un cliente real (R-23).
        const key = crypto.randomUUID();
        try {
          for (;;) {
            try {
              await api.reserve(tok, eventId, [seat.seatId], key);
              state.won++;
              state.winners.push(seat.seatId);
              break;
            } catch (err) {
              const transient = err instanceof ApiError && (err.status === 503 || err.status === 504);
              if (transient && performance.now() - t0 < 20_000) {
                state.retries++;
                await new Promise((r) => setTimeout(r, 150 + Math.random() * 300));
                continue;
              }
              if (err instanceof ApiError && err.status === 409) state.conflict++;
              else state.other++;
              break;
            }
          }
        } finally {
          state.latencies.push(performance.now() - t0);
          state.done++;
          state.elapsedMs = Date.now() - startedAt;
          setSim({ ...state, latencies: [...state.latencies], winners: [...state.winners] });
        }
      }),
    );
    await Promise.all(jobs);
    state.running = false;
    setSim({ ...state });
    seats.bump();
    const exact = state.won === targets.length && state.other === 0;
    toast({
      tone: exact ? 'ok' : state.won > targets.length ? 'bad' : 'warn',
      title: exact ? 'Exclusión mutua verificada' : 'Competencia terminada',
      body: `${state.won} ganadores para ${targets.length} asientos · ${state.conflict} × 409 · ${state.other} otros`,
    });
  };

  const hoveredPrice = hover ? priceOf.get(hover.seat.zone) : undefined;

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
      <Card
        title={`Mapa de asientos · ${eventId}`}
        icon={<Icon name="seats" />}
        right={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={connected ? 'ok' : 'warn'} live>
              {connected ? 'en vivo' : 'reconectando'}
            </Badge>
            {seats.data && (
              <span className="font-mono text-xs">
                réplica {seats.data.servedBy ?? '?'} · LSN <AnimatedNumber value={seats.data.appliedLsn} />
              </span>
            )}
          </span>
        }
      >
        <ErrorBanner error={seats.error} what={`/v1/events/${eventId}/seats`} />

        <div className="mb-4 flex flex-wrap items-center gap-4">
          <Ring value={counts.SOLD / total} tone="bad" size={72}>
            <div>
              <div className="font-mono text-sm font-semibold">{Math.round((counts.SOLD / total) * 100)}%</div>
              <div className="text-[9px] uppercase text-slate-400">vendido</div>
            </div>
          </Ring>
          <div className="grid flex-1 grid-cols-3 gap-2 text-xs">
            {(['AVAILABLE', 'LOCKED', 'SOLD'] as const).map((st) => (
              <div key={st} className="rounded-lg border border-slate-800 bg-slate-950/40 px-3 py-2">
                <div className="flex items-center gap-1.5 text-slate-400">
                  <span className={`h-2.5 w-2.5 rounded-sm ${SEAT_STYLE[st].split(' ').slice(0, 3).join(' ')}`} />
                  {STATUS_ES[st]}
                </div>
                <div className="font-mono text-lg tabular-nums">
                  <AnimatedNumber value={counts[st]} />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-slate-500">Zona:</span>
          {[null, ...zones.map(([z]) => z)].map((z) => (
            <button
              key={z ?? 'all'}
              type="button"
              onClick={() => setZoneFilter(z)}
              aria-pressed={zoneFilter === z}
              className={`rounded-full px-2.5 py-0.5 text-xs ring-1 transition ${zoneFilter === z ? 'bg-sky-500/20 text-sky-200 ring-sky-500/50' : 'text-slate-400 ring-slate-700 hover:text-slate-100 hover:ring-slate-500'}`}
            >
              {z ?? 'todas'}
            </button>
          ))}
        </div>

        <div className="mx-auto mb-5 w-3/4 rounded-b-[50%] border-b-4 border-sky-500/50 bg-gradient-to-b from-sky-500/10 to-transparent py-1 text-center text-[10px] uppercase tracking-[0.4em] text-sky-300/80">
          escenario
        </div>

        {all.length === 0 && !seats.error && (
          <div className="space-y-2">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        )}

        <div className="space-y-6 overflow-x-auto pb-1 scroll-thin" onMouseLeave={() => setHover(null)}>
          {zones
            .filter(([z]) => !zoneFilter || z === zoneFilter)
            .map(([zone, { rows, c }]) => {
              const zTotal = c.AVAILABLE + c.LOCKED + c.SOLD;
              return (
                <div key={zone} className="animate-fade-in">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-200">
                      Zona {zone}{' '}
                      {priceOf.has(zone) && (
                        <span className="ml-1 font-mono text-xs font-normal text-sky-300">
                          {money(priceOf.get(zone) as number)}
                        </span>
                      )}
                    </h3>
                    <div className="flex w-48 items-center gap-2 text-[11px] text-slate-400">
                      <Bar
                        value={(c.SOLD + c.LOCKED) / (zTotal || 1)}
                        tone={c.AVAILABLE === 0 ? 'bad' : 'warn'}
                        label={`Ocupación zona ${zone}`}
                      />
                      <span className="shrink-0 font-mono">
                        {c.AVAILABLE}/{zTotal} libres
                      </span>
                    </div>
                  </div>
                  <div className="space-y-1">
                    {[...rows.entries()].map(([row, list]) => (
                      <div key={row} className="flex items-center justify-center gap-1">
                        <span className="w-6 shrink-0 text-right font-mono text-[10px] text-slate-500">{row}</span>
                        {list.map((s) => {
                          const isSel = selected.includes(s.seatId);
                          const isWinner = sim?.winners.includes(s.seatId);
                          const isFlash = flashing.has(s.seatId);
                          return (
                            <button
                              key={s.seatId}
                              type="button"
                              onClick={() => toggle(s)}
                              onMouseEnter={(ev) => {
                                const r = ev.currentTarget.getBoundingClientRect();
                                setHover({ seat: s, x: r.left + r.width / 2, y: r.top });
                              }}
                              onFocus={(ev) => {
                                const r = ev.currentTarget.getBoundingClientRect();
                                setHover({ seat: s, x: r.left + r.width / 2, y: r.top });
                              }}
                              onBlur={() => setHover(null)}
                              disabled={s.status !== 'AVAILABLE'}
                              aria-pressed={isSel}
                              aria-label={`Asiento ${s.seatNumber} zona ${zone}: ${STATUS_ES[s.status]}`}
                              style={isFlash ? ({ '--flash': FLASH_COLOR[s.status] } as CSSProperties) : undefined}
                              className={`h-7 w-7 shrink-0 rounded-t-lg rounded-b-sm font-mono text-[10px] transition-all duration-200 disabled:cursor-not-allowed ${isSel ? 'scale-110 bg-gradient-to-b from-sky-400 to-sky-600 text-white shadow-lg shadow-sky-900/60 ring-2 ring-sky-300' : SEAT_STYLE[s.status]} ${isFlash ? 'animate-flash' : ''} ${isWinner ? 'ring-2 ring-violet-400' : ''}`}
                            >
                              {s.seatNumber.replace(/^\d+/, '')}
                            </button>
                          );
                        })}
                        <span className="w-6 shrink-0" />
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
        </div>

        {hover && (
          <div
            role="tooltip"
            className="pointer-events-none fixed z-30 w-52 -translate-x-1/2 -translate-y-full animate-fade-in rounded-lg border border-slate-700 bg-slate-900/95 p-2.5 text-xs shadow-2xl backdrop-blur"
            style={{ left: hover.x, top: hover.y - 8 }}
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-sm font-semibold">{hover.seat.seatNumber}</span>
              <Badge tone={hover.seat.status === 'AVAILABLE' ? 'ok' : hover.seat.status === 'LOCKED' ? 'warn' : 'bad'}>
                {STATUS_ES[hover.seat.status]}
              </Badge>
            </div>
            <div className="mt-1 text-slate-400">
              Zona {hover.seat.zone}
              {hoveredPrice !== undefined && (
                <span className="float-right font-mono text-sky-300">{money(hoveredPrice)}</span>
              )}
            </div>
            {hover.seat.txId && <div className="mt-1 font-mono text-slate-500">tx {hover.seat.txId.slice(0, 8)}…</div>}
            {hover.seat.status === 'LOCKED' && hover.seat.expiresAt && (
              <div className="mt-1.5">
                <div className="mb-0.5 flex justify-between text-amber-300">
                  <span>lock expira</span>
                  <span className="font-mono">{Math.max(0, (hover.seat.expiresAt - now) / 1000).toFixed(1)} s</span>
                </div>
                <Bar value={(hover.seat.expiresAt - now) / 10_000} tone="warn" />
              </div>
            )}
            {hover.seat.status === 'AVAILABLE' && <div className="mt-1 text-emerald-300">clic para seleccionar</div>}
          </div>
        )}
      </Card>

      <div className="space-y-4">
        <Card title="Reservar" icon={<Icon name="bolt" />}>
          <p className="mb-3 text-xs text-slate-400">
            Hasta {MAX_SELECTION} asientos. La reserva recorre edge → booking (2PC) → seat-lock + billing.
          </p>
          <div className="mb-3 flex min-h-[2rem] flex-wrap gap-1.5">
            {selected.length === 0 && <span className="text-xs text-slate-500">sin selección</span>}
            {selected.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => setSelected((s) => s.filter((x) => x !== id))}
                className="flex animate-pop items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-xs text-sky-200 ring-1 ring-sky-500/40 hover:bg-rose-500/20 hover:text-rose-200 hover:ring-rose-500/40"
                aria-label={`Quitar ${shortSeat(id)}`}
              >
                {shortSeat(id)} <Icon name="x" className="h-3 w-3" />
              </button>
            ))}
          </div>
          {selected.length > 0 && selTotal > 0 && (
            <div className="mb-3 flex items-baseline justify-between rounded-lg bg-slate-950/50 px-3 py-2">
              <span className="text-xs text-slate-400">total estimado</span>
              <span className="font-mono text-lg text-sky-200">
                <AnimatedNumber value={selTotal} format={(v) => money(v)} />
              </span>
            </div>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={pickRandom}
              title="Elegir asientos libres al azar"
              className="flex items-center gap-1 rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-300 transition hover:border-sky-500 hover:text-white"
            >
              <Icon name="dice" /> Al azar
            </button>
            <button
              type="button"
              disabled={busy || selected.length === 0}
              onClick={() => void reserve()}
              className="relative flex-1 overflow-hidden rounded-lg bg-gradient-to-r from-sky-600 to-violet-600 px-3 py-2 text-sm font-medium text-white shadow-lg shadow-sky-900/40 transition hover:brightness-110 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? (
                <span className="flex items-center justify-center gap-2">
                  <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                  Reservando…
                </span>
              ) : (
                `Reservar ${selected.length || ''}`
              )}
            </button>
          </div>
        </Card>

        <Card title="Simular competencia" icon={<Icon name="chaos" />}>
          <p className="mb-3 text-xs text-slate-400">
            Varios compradores piden <b>los mismos asientos a la vez</b>. Debe haber exactamente un ganador por asiento.
          </p>
          <label className="mb-1 flex justify-between text-xs text-slate-400" htmlFor="sim-seats">
            asientos <span className="font-mono text-slate-200">{simSeats}</span>
          </label>
          <input
            id="sim-seats"
            type="range"
            min={1}
            max={20}
            value={simSeats}
            onChange={(e) => setSimSeats(Number(e.target.value))}
            className="mb-2 w-full accent-sky-500"
          />
          <label className="mb-1 flex justify-between text-xs text-slate-400" htmlFor="sim-buyers">
            compradores por asiento <span className="font-mono text-slate-200">{simBuyers}</span>
          </label>
          <input
            id="sim-buyers"
            type="range"
            min={2}
            max={5}
            value={simBuyers}
            onChange={(e) => setSimBuyers(Number(e.target.value))}
            className="mb-3 w-full accent-violet-500"
          />
          <button
            type="button"
            disabled={sim?.running || counts.AVAILABLE === 0}
            onClick={() => void simulate()}
            className="w-full rounded-lg bg-rose-600/90 px-3 py-2 text-sm font-medium text-white transition hover:bg-rose-500 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {sim?.running
              ? `En curso… ${sim.done}/${sim.total}`
              : `Lanzar ${simSeats * simBuyers} peticiones simultáneas`}
          </button>
          {sim && (
            <div className="mt-3 animate-fade-in space-y-2">
              <Bar value={sim.done / sim.total} tone={sim.running ? 'info' : 'ok'} label="Progreso de la simulación" />
              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                <div className="rounded-lg bg-emerald-500/10 py-1.5">
                  <div className="font-mono text-lg text-emerald-300">{sim.won}</div>
                  <div className="text-slate-400">ganan (201)</div>
                </div>
                <div className="rounded-lg bg-amber-500/10 py-1.5">
                  <div className="font-mono text-lg text-amber-300">{sim.conflict}</div>
                  <div className="text-slate-400">pierden (409)</div>
                </div>
                <div className="rounded-lg bg-rose-500/10 py-1.5">
                  <div className="font-mono text-lg text-rose-300">{sim.other}</div>
                  <div className="text-slate-400">otros</div>
                </div>
              </div>
              <div className="flex justify-between font-mono text-[11px] text-slate-400">
                <span>p50 {Math.round(pct(sim.latencies, 50))} ms</span>
                <span>p95 {Math.round(pct(sim.latencies, 95))} ms</span>
                <span>{(sim.elapsedMs / 1000).toFixed(2)} s</span>
                <span>{sim.retries} reintentos</span>
              </div>
              {!sim.running && (
                <p
                  className={`text-xs ${sim.won === sim.total / simBuyers && sim.other === 0 ? 'text-emerald-300' : 'text-amber-300'}`}
                >
                  {sim.won === sim.total / simBuyers && sim.other === 0
                    ? '✓ Un ganador por asiento, cero sobreventa (marcados en violeta).'
                    : 'Revisa los resultados: no todos los asientos tuvieron ganador.'}
                </p>
              )}
            </div>
          )}
        </Card>

        <Card title="Actividad en vivo">
          {feed.length === 0 ? (
            <p className="text-sm text-slate-500">Sin eventos todavía para este evento.</p>
          ) : (
            <ul className="max-h-64 space-y-1 overflow-y-auto font-mono text-xs scroll-thin" aria-live="polite">
              {feed.map((e) => {
                const tx = typeof e.data.txId === 'string' ? e.data.txId : null;
                return (
                  <li key={e.id} className="animate-slide-in">
                    <button
                      type="button"
                      disabled={!tx}
                      onClick={() => tx && onTrace(tx)}
                      className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left enabled:hover:bg-slate-800"
                    >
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
                      <span className="truncate text-slate-400">
                        {((e.data.seatIds as string[] | undefined) ?? []).map((s) => s.split(':').pop()).join(',')}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
