import { useCallback, useEffect, useRef, useState } from 'react';
import { api, money, type Phase, type ReservationDetail } from '../api';
import { useEventStream, type StreamEvent } from '../hooks';
import { Badge, Card, ErrorBanner, fmtMs, fmtTime, Icon, type Tone } from '../ui';

const STATE_TONE: Record<string, Tone> = {
  COMMITTED: 'ok',
  ABORTED: 'bad',
  COMPENSATED: 'warn',
  COMMITTING: 'info',
  ABORTING: 'warn',
  PREPARING: 'info',
  UNKNOWN: 'warn',
};

const OUTCOME_COLOR: Record<string, string> = {
  ok: 'from-emerald-400 to-emerald-600',
  error: 'from-rose-400 to-rose-600',
  timeout: 'from-amber-400 to-amber-600',
  skipped: 'from-slate-400 to-slate-600',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Pasos lógicos del 2PC para el resumen visual. */
const STEPS = [
  { id: 'pricing', label: 'Cotizar', match: (p: Phase) => p.phase === 'pricing' },
  { id: 'prepare', label: 'Preparar', match: (p: Phase) => p.phase === 'prepare' },
  { id: 'decide', label: 'Decidir', match: (p: Phase) => p.phase === 'decision' },
  { id: 'commit', label: 'Confirmar', match: (p: Phase) => p.phase === 'commit' },
  { id: 'abort', label: 'Abortar / compensar', match: (p: Phase) => /abort|compensate|recovery/.test(p.phase) },
];

function Stepper({ detail }: { detail: ReservationDetail }) {
  const states = STEPS.map((s) => {
    const ph = detail.phases.filter(s.match);
    if (ph.length === 0) return { ...s, tone: 'muted' as Tone, n: 0 };
    const bad = ph.some((p) => p.outcome === 'error' || p.outcome === 'timeout');
    return { ...s, tone: (bad ? 'bad' : 'ok') as Tone, n: ph.length };
  }).filter((s) => s.id !== 'abort' || s.n > 0);
  const color: Record<Tone, string> = {
    ok: 'bg-emerald-500 text-emerald-950',
    bad: 'bg-rose-500 text-rose-950',
    warn: 'bg-amber-400 text-amber-950',
    info: 'bg-sky-500 text-sky-950',
    muted: 'bg-slate-700 text-slate-400',
  };
  return (
    <ol className="mb-5 flex items-center gap-1" aria-label="Pasos del 2PC">
      {states.map((s, i) => (
        <li key={s.id} className="flex flex-1 items-center gap-1">
          <div className="flex flex-col items-center gap-1">
            <span
              className={`grid h-8 w-8 animate-pop place-items-center rounded-full text-xs font-bold ${color[s.tone]}`}
              style={{ animationDelay: `${i * 120}ms` }}
            >
              {s.tone === 'ok' ? '✓' : s.tone === 'bad' ? '✕' : i + 1}
            </span>
            <span className="whitespace-nowrap text-[11px] text-slate-400">{s.label}</span>
          </div>
          {i < states.length - 1 && (
            <div className="mb-5 h-0.5 flex-1 overflow-hidden rounded bg-slate-800">
              <div
                className={`h-full transition-all duration-700 ${s.tone === 'muted' ? 'w-0' : s.tone === 'bad' ? 'w-full bg-rose-500' : 'w-full bg-emerald-500'}`}
                style={{ transitionDelay: `${i * 150}ms` }}
              />
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Cascada de una reserva: fases persistidas por el coordinador 2PC (tx_log), con su duración real. */
export function TraceView({ txId, setTxId }: { txId: string; setTxId: (id: string) => void }) {
  const [input, setInput] = useState(txId);
  const [detail, setDetail] = useState<ReservationDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<{ txId: string; state: string; ts: number }[]>([]);
  const [follow, setFollow] = useState(false);
  const [grown, setGrown] = useState(false);
  const [hoverSeq, setHoverSeq] = useState<number | null>(null);
  const followRef = useRef(follow);
  followRef.current = follow;

  useEffect(() => setInput(txId), [txId]);

  const load = useCallback(async (id: string) => {
    if (!UUID.test(id)) return;
    try {
      setDetail(await api.reservation(id));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    setDetail(null);
    setGrown(false);
    void load(txId);
  }, [txId, load]);

  // Las barras crecen desde 0 al cargar una traza nueva.
  useEffect(() => {
    if (!detail) return undefined;
    const id = requestAnimationFrame(() => setGrown(true));
    return () => cancelAnimationFrame(id);
  }, [detail?.transactionId]);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      const id = String(e.data.txId ?? '');
      const state = String(e.data.state ?? '');
      setRecent((r) => [{ txId: id, state, ts: e.ts }, ...r.filter((x) => x.txId !== id)].slice(0, 15));
      if (id === txId)
        void load(id); // la traza abierta se actualiza en vivo
      else if (followRef.current && UUID.test(id) && (state === 'COMMITTED' || state === 'ABORTED')) setTxId(id);
    },
    [txId, load, setTxId],
  );
  const { connected } = useEventStream(['tx_phase'], onEvent);

  const phases = detail?.phases ?? [];
  const t0 = detail?.createdAt ?? 0;
  const tEnd = Math.max(t0 + 1, ...phases.map((p) => p.startedAt + (p.durationMs ?? 0)));
  const total = tEnd - t0;
  const hovered = phases.find((p) => p.seq === hoverSeq) ?? null;

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_300px]">
      <Card
        title="Traza de reserva (cascada 2PC)"
        icon={<Icon name="trace" />}
        right={detail ? <span className="font-mono text-xs">trace {detail.traceId.slice(0, 16)}</span> : undefined}
      >
        <form
          className="mb-4 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setTxId(input.trim());
          }}
        >
          <label htmlFor="txid" className="sr-only">
            ID de transacción
          </label>
          <input
            id="txid"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="transactionId (uuid)"
            className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-sm transition focus:border-sky-500"
          />
          <button
            type="submit"
            className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white transition hover:bg-sky-500"
          >
            Ver
          </button>
        </form>
        <ErrorBanner error={error} what={`/v1/reservations/${txId}`} />
        {!detail && !error && (
          <div className="grid place-items-center gap-2 py-10 text-center text-sm text-slate-400">
            <Icon name="trace" className="h-10 w-10 text-slate-600" />
            Elige una transacción reciente, activa «seguir en vivo» o reserva un asiento en «Asientos».
          </div>
        )}
        {detail && (
          <div className="animate-fade-in">
            <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                [
                  'estado',
                  <Badge key="s" tone={STATE_TONE[detail.state] ?? 'muted'}>
                    {detail.state}
                  </Badge>,
                ],
                [
                  'decisión',
                  <span key="d" className="font-mono">
                    {detail.decision ?? '—'}
                  </span>,
                ],
                [
                  'duración',
                  <span key="t" className="font-mono">
                    {fmtMs(detail.durationMs)}
                  </span>,
                ],
                [
                  'importe',
                  <span key="m" className="font-mono">
                    {money(detail.amountCents)}
                  </span>,
                ],
              ].map(([k, v]) => (
                <div key={String(k)} className="rounded-lg bg-slate-950/50 px-3 py-2">
                  <div className="text-[10px] uppercase text-slate-500">{k}</div>
                  <div className="mt-0.5 text-sm">{v}</div>
                </div>
              ))}
            </div>
            {detail.reason && <p className="mb-3 text-sm text-amber-300">motivo: {detail.reason}</p>}
            <Stepper detail={detail} />
            <ol className="space-y-1.5" aria-label="Fases de la transacción">
              {phases.map((p, i) => {
                const left = ((p.startedAt - t0) / total) * 100;
                const width = Math.max(0.8, (((p.durationMs ?? 0) || 1) / total) * 100);
                return (
                  <li
                    key={p.seq}
                    onMouseEnter={() => setHoverSeq(p.seq)}
                    onMouseLeave={() => setHoverSeq(null)}
                    className={`grid grid-cols-[150px_1fr_80px] items-center gap-2 rounded px-1 text-xs transition sm:grid-cols-[190px_1fr_90px] ${hoverSeq === p.seq ? 'bg-slate-800/60' : ''}`}
                  >
                    <span className="truncate font-mono text-slate-300" title={p.detail ?? ''}>
                      {p.phase}:{p.participant}
                    </span>
                    <span className="relative h-5 rounded bg-slate-800/70" aria-hidden="true">
                      <span
                        className={`absolute top-0.5 h-4 rounded bg-gradient-to-r shadow ${OUTCOME_COLOR[p.outcome] ?? 'from-sky-400 to-sky-600'}`}
                        style={{
                          left: `${left}%`,
                          width: grown ? `${Math.min(width, 100 - left)}%` : '0%',
                          transition: `width .6s cubic-bezier(.2,.8,.2,1) ${i * 70}ms`,
                        }}
                      />
                    </span>
                    <span className="text-right font-mono text-slate-400">
                      {fmtMs(p.durationMs)} {p.httpStatus ? `· ${p.httpStatus}` : ''}
                    </span>
                    <span className="sr-only">
                      {p.phase} en {p.participant}: {p.outcome}, {p.durationMs ?? 0} ms
                    </span>
                  </li>
                );
              })}
            </ol>
            <div className="mt-3 min-h-[3.5rem] rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 text-xs">
              {hovered ? (
                <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono sm:grid-cols-4">
                  <span className="text-slate-500">fase</span>
                  <span>{hovered.phase}</span>
                  <span className="text-slate-500">participante</span>
                  <span>{hovered.participant}</span>
                  <span className="text-slate-500">inicio</span>
                  <span>+{hovered.startedAt - t0} ms</span>
                  <span className="text-slate-500">resultado</span>
                  <span>
                    {hovered.outcome}
                    {hovered.httpStatus ? ` (${hovered.httpStatus})` : ''}
                  </span>
                  {hovered.detail && <span className="col-span-full truncate text-slate-400">{hovered.detail}</span>}
                </div>
              ) : (
                <span className="text-slate-500">
                  Pasa el ratón sobre una fase para ver su detalle. Escala 0 → {fmtMs(total)} · verde ok, rojo error,
                  ámbar timeout, gris omitida.
                </span>
              )}
            </div>
          </div>
        )}
      </Card>
      <Card
        title="Transacciones recientes"
        right={
          <Badge tone={connected ? 'ok' : 'warn'} live>
            {connected ? 'en vivo' : '…'}
          </Badge>
        }
      >
        <label className="mb-3 flex cursor-pointer items-center justify-between rounded-lg bg-slate-950/50 px-3 py-2 text-sm">
          <span>
            Seguir en vivo
            <span className="block text-[11px] text-slate-500">abre cada transacción que termina</span>
          </span>
          <span className="relative">
            <input
              type="checkbox"
              checked={follow}
              onChange={(e) => setFollow(e.target.checked)}
              className="peer sr-only"
            />
            <span className="block h-5 w-9 rounded-full bg-slate-700 transition peer-checked:bg-sky-500" />
            <span className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition peer-checked:translate-x-4" />
          </span>
        </label>
        {recent.length === 0 ? (
          <p className="text-sm text-slate-500">Esperando transacciones…</p>
        ) : (
          <ul className="space-y-1 text-xs">
            {recent.map((r) => (
              <li key={r.txId} className="animate-slide-in">
                <button
                  type="button"
                  onClick={() => setTxId(r.txId)}
                  className={`flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left transition hover:bg-slate-800 ${r.txId === txId ? 'bg-sky-500/10 ring-1 ring-sky-500/30' : ''}`}
                >
                  <span className="font-mono text-slate-300">{r.txId.slice(0, 8)}…</span>
                  <Badge tone={STATE_TONE[r.state] ?? 'muted'}>{r.state}</Badge>
                  <span className="text-slate-500">{fmtTime(r.ts)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
