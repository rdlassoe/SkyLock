import { useCallback, useEffect, useState } from 'react';
import { api, type Experiment, type Scenario } from '../api';
import { useEventStream, useNow, type StreamEvent } from '../hooks';
import { Badge, Bar, Card, ErrorBanner, fmtTime, Icon, useToast, type Tone } from '../ui';

const RISK_TONE: Record<string, Tone> = { low: 'ok', medium: 'warn', high: 'bad' };
const RISK_ES: Record<string, string> = { low: 'bajo', medium: 'medio', high: 'alto' };

function fmtObserved(v: number | null | undefined, unit?: string): string {
  if (v === null || v === undefined || Number.isNaN(v)) return 'n/d';
  return `${Math.round(v * 1000) / 1000}${unit ? ` ${unit}` : ''}`;
}

const TIMELINE_COLOR = (type: string): string =>
  /kill|stop|partition|isolat|cut|inject/i.test(type)
    ? 'bg-rose-400'
    : /heal|restor|recover|elected|finished/i.test(type)
      ? 'bg-emerald-400'
      : 'bg-sky-400';

/**
 * Panel de caos: lanza los escenarios reales del chaos-autoscaler (vía edge) y muestra el
 * timeline en vivo y el veredicto calculado por el orquestador a partir de sus aserciones.
 * El token de caos lo escribe el operador; no se guarda (solo vive en memoria de la pestaña).
 */
export function ChaosView() {
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [token, setToken] = useState('');
  const [running, setRunning] = useState<Experiment | null>(null);
  const [history, setHistory] = useState<Experiment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<StreamEvent[]>([]);
  const [confirm, setConfirm] = useState<Scenario | null>(null);
  const toast = useToast();
  const now = useNow(250);

  useEffect(() => {
    api.scenarios().then(setScenarios, (e: Error) => setError(e.message));
    api.experiments().then(setHistory, () => undefined);
  }, []);

  // Seguimiento del experimento en curso hasta FINISHED/DIRTY.
  useEffect(() => {
    if (!running || running.status === 'FINISHED' || running.status === 'DIRTY') return undefined;
    const id = setInterval(() => {
      api.experiment(running.experimentId).then(
        (e) => {
          setRunning(e);
          if (e.status === 'FINISHED' || e.status === 'DIRTY') api.experiments().then(setHistory, () => undefined);
        },
        () => undefined,
      );
    }, 700);
    return () => clearInterval(id);
  }, [running]);

  const onEvent = useCallback((e: StreamEvent) => setLive((l) => [e, ...l].slice(0, 40)), []);
  const { connected } = useEventStream(
    [
      'chaos_started',
      'node_killed',
      'healed',
      'chaos_finished',
      'leader_elected',
      'billing_failover',
      'circuit_state_changed',
      'read_only_entered',
    ],
    onEvent,
  );

  const run = async (scenario: string) => {
    setError(null);
    setLive([]);
    setConfirm(null);
    try {
      const { experimentId } = await api.runChaos(token, scenario);
      setRunning(await api.experiment(experimentId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toast({ tone: 'bad', title: `No se pudo lanzar ${scenario}`, body: msg });
    }
  };

  const busy = running !== null && running.status !== 'FINISHED' && running.status !== 'DIRTY';
  const shown = running ?? history[0] ?? null;
  const shownScenario = scenarios.find((s) => s.id === shown?.scenario);
  const elapsed = shown ? (shown.finishedAt ?? now) - shown.startedAt : 0;
  const expected = shownScenario?.durationMs ?? 0;
  const lastVerdict = new Map<string, Experiment>();
  for (const h of history) if (!lastVerdict.has(h.scenario)) lastVerdict.set(h.scenario, h);
  const passCount = [...lastVerdict.values()].filter((h) => h.verdict === 'PASS').length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
        <Icon name="chaos" className="h-5 w-5 text-rose-300" />
        <label htmlFor="chaos-token" className="text-sm text-slate-300">
          Token de caos
        </label>
        <input
          id="chaos-token"
          type="password"
          autoComplete="off"
          placeholder="CHAOS_TOKEN del .env"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm transition focus:border-rose-500"
        />
        <span className="text-xs text-slate-400">
          última ronda:{' '}
          <span
            className={`font-mono ${lastVerdict.size === 0 ? 'text-slate-500' : passCount === lastVerdict.size ? 'text-emerald-300' : 'text-amber-300'}`}
          >
            {lastVerdict.size === 0 ? 'sin ejecuciones' : `${passCount}/${lastVerdict.size} PASS`}
          </span>
        </span>
      </div>
      <ErrorBanner error={error} what="chaos-autoscaler" />

      <div className="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <div className="grid content-start gap-2 sm:grid-cols-2">
          {scenarios.map((s, i) => {
            const prev = lastVerdict.get(s.id);
            const isRunning = busy && running?.scenario === s.id;
            return (
              <div
                key={s.id}
                className={`group relative animate-fade-in overflow-hidden rounded-xl border bg-slate-900/60 p-3 transition hover:-translate-y-0.5 ${isRunning ? 'border-rose-500/70 shadow-lg shadow-rose-900/30' : 'border-slate-800 hover:border-slate-600'}`}
                style={{ animationDelay: `${i * 40}ms` }}
              >
                {isRunning && <div className="absolute inset-x-0 top-0 h-0.5 animate-glow bg-rose-500" />}
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="font-mono text-xs text-sky-300">{s.id}</span>
                    <div className="text-sm font-medium leading-tight">{s.name}</div>
                  </div>
                  {prev?.verdict && <Badge tone={prev.verdict === 'PASS' ? 'ok' : 'bad'}>{prev.verdict}</Badge>}
                </div>
                <p className="mt-1.5 line-clamp-2 text-xs text-slate-400" title={s.description}>
                  {s.description}
                </p>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-[11px] text-slate-500">
                    <Badge tone={RISK_TONE[s.risk] ?? 'muted'}>riesgo {RISK_ES[s.risk] ?? s.risk}</Badge>~
                    {Math.round(s.durationMs / 1000)} s
                  </span>
                  <button
                    type="button"
                    disabled={busy || token.length === 0}
                    onClick={() => setConfirm(s)}
                    aria-label={`Ejecutar ${s.id}: ${s.name}`}
                    title={token.length === 0 ? 'Escribe el token de caos primero' : undefined}
                    className="flex items-center gap-1 rounded-lg bg-rose-600/90 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-rose-500 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Icon name="play" className="h-3 w-3" /> Ejecutar
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="space-y-4">
          <Card
            title={shown ? `Experimento ${shown.scenario}` : 'Experimento'}
            right={
              shown ? (
                <Badge
                  tone={shown.status === 'DIRTY' ? 'bad' : shown.status === 'FINISHED' ? 'muted' : 'info'}
                  live={busy}
                >
                  {shown.status}
                </Badge>
              ) : undefined
            }
          >
            {!shown && (
              <p className="text-sm text-slate-500">Ningún experimento todavía. Elige un escenario y ejecútalo.</p>
            )}
            {shown && (
              <>
                {shown.verdict ? (
                  <div
                    key={`${shown.experimentId}-v`}
                    className={`mb-4 flex animate-pop items-center gap-3 rounded-xl p-3 ${shown.verdict === 'PASS' ? 'bg-emerald-500/10 ring-1 ring-emerald-500/40' : 'bg-rose-500/10 ring-1 ring-rose-500/40'}`}
                  >
                    <span
                      className={`grid h-10 w-10 place-items-center rounded-full text-xl font-bold ${shown.verdict === 'PASS' ? 'bg-emerald-500 text-emerald-950' : 'bg-rose-500 text-rose-950'}`}
                    >
                      {shown.verdict === 'PASS' ? '✓' : '✕'}
                    </span>
                    <div>
                      <div className="font-semibold">
                        {shown.verdict === 'PASS' ? 'El sistema resistió' : 'Falló una aserción'}
                      </div>
                      <div className="text-xs text-slate-400">
                        {shown.assertions.filter((a) => a.pass).length}/{shown.assertions.length} aserciones ·{' '}
                        {(elapsed / 1000).toFixed(1)} s · {fmtTime(shown.startedAt)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="mb-4">
                    <div className="mb-1 flex justify-between text-xs text-slate-400">
                      <span className="flex items-center gap-2">
                        <span className="h-3 w-3 animate-spin rounded-full border-2 border-rose-400/40 border-t-rose-400" />
                        en curso
                      </span>
                      <span className="font-mono">
                        {(elapsed / 1000).toFixed(1)} s{expected ? ` / ~${Math.round(expected / 1000)} s` : ''}
                      </span>
                    </div>
                    <Bar value={expected ? elapsed / expected : 0} tone="bad" label="Progreso del experimento" />
                  </div>
                )}

                <ul className="mb-4 space-y-1.5">
                  {shown.assertions.map((a) => (
                    <li
                      key={a.id}
                      className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition ${a.pass === undefined ? 'bg-slate-950/40' : a.pass ? 'bg-emerald-500/5' : 'bg-rose-500/10'}`}
                    >
                      <span
                        className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-[10px] font-bold ${a.pass === undefined ? 'bg-slate-700 text-slate-400' : a.pass ? 'bg-emerald-500 text-emerald-950' : 'bg-rose-500 text-rose-950'}`}
                      >
                        {a.pass === undefined ? '…' : a.pass ? '✓' : '✕'}
                      </span>
                      <span className="flex-1">{a.description}</span>
                      <span className="font-mono">{fmtObserved(a.observed, a.unit)}</span>
                      <span className="font-mono text-slate-500">
                        {a.op} {a.threshold}
                        {a.unit ? ` ${a.unit}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
                {shown.error && <p className="mb-2 text-xs text-rose-300">error: {shown.error}</p>}

                <h3 className="mb-2 text-xs font-semibold uppercase text-slate-400">Línea de tiempo</h3>
                <ol className="relative ml-2 space-y-2 border-l border-slate-700 pl-4">
                  {shown.timeline.map((t, i) => (
                    <li
                      key={`${t.type}-${i}`}
                      className="relative animate-slide-in text-xs"
                      style={{ animationDelay: `${Math.min(i, 10) * 40}ms` }}
                    >
                      <span
                        className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full ring-4 ring-slate-900 ${TIMELINE_COLOR(t.type)}`}
                      />
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-slate-500">+{(t.monotonicMs / 1000).toFixed(2)} s</span>
                        <span className="font-medium text-slate-200">{t.type}</span>
                      </div>
                      {Object.keys(t.data).length > 0 && (
                        <div className="truncate font-mono text-[11px] text-slate-500" title={JSON.stringify(t.data)}>
                          {JSON.stringify(t.data)}
                        </div>
                      )}
                    </li>
                  ))}
                </ol>
                {shown.artifactPath && <p className="mt-3 text-xs text-slate-500">artefacto: {shown.artifactPath}</p>}
              </>
            )}
          </Card>

          <div className="grid gap-4 md:grid-cols-2">
            <Card
              title="Eventos en vivo"
              right={
                <Badge tone={connected ? 'ok' : 'warn'} live>
                  {connected ? 'en vivo' : '…'}
                </Badge>
              }
            >
              {live.length === 0 ? (
                <p className="text-sm text-slate-500">Los eventos del experimento aparecerán aquí.</p>
              ) : (
                <ul className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-xs scroll-thin" aria-live="polite">
                  {live.map((e) => (
                    <li key={e.id} className="flex animate-slide-in gap-2">
                      <span className="text-slate-500">{fmtTime(e.ts)}</span>
                      <span className="text-amber-300">{e.type}</span>
                      <span className="truncate text-slate-400">
                        {e.service}-{e.nodeId}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Historial">
              <ul className="max-h-56 space-y-1 overflow-y-auto text-xs scroll-thin">
                {history.slice(0, 20).map((h) => (
                  <li key={h.experimentId}>
                    <button
                      type="button"
                      onClick={() => setRunning(h)}
                      className={`flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left transition hover:bg-slate-800 ${shown?.experimentId === h.experimentId ? 'bg-sky-500/10' : ''}`}
                    >
                      <span className="font-mono text-sky-300">{h.scenario}</span>
                      <span className="text-slate-500">{fmtTime(h.startedAt)}</span>
                      {h.verdict ? (
                        <Badge tone={h.verdict === 'PASS' ? 'ok' : 'bad'}>{h.verdict}</Badge>
                      ) : (
                        <Badge tone="info">{h.status}</Badge>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        </div>
      </div>

      {confirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Confirmar ${confirm.id}`}
          className="fixed inset-0 z-40 grid place-items-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={() => setConfirm(null)}
        >
          <div
            className="w-full max-w-md animate-pop rounded-2xl border border-rose-500/40 bg-slate-900 p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center gap-2">
              <Icon name="chaos" className="h-5 w-5 text-rose-300" />
              <h2 className="font-semibold">
                Ejecutar {confirm.id}: {confirm.name}
              </h2>
            </div>
            <p className="mb-2 text-sm text-slate-300">{confirm.description}</p>
            <p className="mb-4 font-mono text-xs text-slate-500">{confirm.implementation}</p>
            <p className="mb-4 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              Afecta contenedores reales durante ~{Math.round(confirm.durationMs / 1000)} s. El orquestador restaura el
              estado al terminar.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirm(null)}
                className="flex-1 rounded-lg border border-slate-700 py-2 text-sm hover:bg-slate-800"
              >
                Cancelar
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => void run(confirm.id)}
                className="flex-1 rounded-lg bg-rose-600 py-2 text-sm font-medium text-white hover:bg-rose-500"
              >
                Ejecutar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
