import { useCallback, useEffect, useState } from 'react';
import { api, money, type ReservationDetail } from '../api';
import { useEventStream, type StreamEvent } from '../hooks';
import { Badge, Card, ErrorBanner, fmtMs, fmtTime, type Tone } from '../ui';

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
  ok: 'bg-emerald-500',
  error: 'bg-rose-500',
  timeout: 'bg-amber-500',
  skipped: 'bg-slate-500',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Cascada de una reserva: fases persistidas por el coordinador 2PC (tx_log), con su duración real. */
export function TraceView({ txId, setTxId }: { txId: string; setTxId: (id: string) => void }) {
  const [input, setInput] = useState(txId);
  const [detail, setDetail] = useState<ReservationDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<{ txId: string; state: string; ts: number }[]>([]);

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
    void load(txId);
  }, [txId, load]);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      const id = String(e.data.txId ?? '');
      const state = String(e.data.state ?? '');
      setRecent((r) => [{ txId: id, state, ts: e.ts }, ...r.filter((x) => x.txId !== id)].slice(0, 15));
      if (id === txId) void load(id); // la traza abierta se actualiza en vivo
    },
    [txId, load],
  );
  const { connected } = useEventStream(['tx_phase'], onEvent);

  const phases = detail?.phases ?? [];
  const t0 = detail?.createdAt ?? 0;
  const tEnd = Math.max(t0 + 1, ...phases.map((p) => p.startedAt + (p.durationMs ?? 0)));
  const total = tEnd - t0;

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_300px]">
      <Card
        title="Traza de reserva (cascada 2PC)"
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
            className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-sm"
          />
          <button type="submit" className="rounded bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500">
            Ver
          </button>
        </form>
        <ErrorBanner error={error} what={`/v1/reservations/${txId}`} />
        {!detail && !error && (
          <p className="text-sm text-slate-400">Elige una transacción reciente o reserva un asiento en «Asientos».</p>
        )}
        {detail && (
          <>
            <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
              <Badge tone={STATE_TONE[detail.state] ?? 'muted'}>{detail.state}</Badge>
              <span className="text-slate-400">decisión</span>{' '}
              <span className="font-mono">{detail.decision ?? '—'}</span>
              <span className="text-slate-400">total</span>{' '}
              <span className="font-mono">{fmtMs(detail.durationMs)}</span>
              <span className="text-slate-400">importe</span>{' '}
              <span className="font-mono">{money(detail.amountCents)}</span>
              {detail.reason && <span className="text-amber-300">motivo: {detail.reason}</span>}
            </div>
            <ol className="space-y-1.5" aria-label="Fases de la transacción">
              {phases.map((p) => {
                const left = ((p.startedAt - t0) / total) * 100;
                const width = Math.max(0.6, (((p.durationMs ?? 0) || 1) / total) * 100);
                return (
                  <li
                    key={p.seq}
                    className="grid grid-cols-[150px_1fr_80px] items-center gap-2 text-xs sm:grid-cols-[190px_1fr_90px]"
                  >
                    <span className="truncate font-mono text-slate-300" title={p.detail ?? ''}>
                      {p.phase}:{p.participant}
                    </span>
                    <span className="relative h-4 rounded bg-slate-800" aria-hidden="true">
                      <span
                        className={`absolute top-0 h-4 rounded ${OUTCOME_COLOR[p.outcome] ?? 'bg-sky-500'}`}
                        style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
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
            <p className="mt-3 text-xs text-slate-500">
              Escala: 0 → {fmtMs(total)} desde la creación de la transacción. Verde = ok, rojo = error, ámbar = timeout,
              gris = omitida.
            </p>
          </>
        )}
      </Card>
      <Card
        title="Transacciones recientes"
        right={<Badge tone={connected ? 'ok' : 'warn'}>{connected ? 'SSE' : '…'}</Badge>}
      >
        {recent.length === 0 ? (
          <p className="text-sm text-slate-500">Esperando eventos tx_phase…</p>
        ) : (
          <ul className="space-y-1 text-xs">
            {recent.map((r) => (
              <li key={r.txId}>
                <button
                  type="button"
                  onClick={() => setTxId(r.txId)}
                  className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-slate-800"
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
