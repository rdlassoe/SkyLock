import { useCallback, useEffect, useState } from 'react';
import { api, type Experiment, type Scenario } from '../api';
import { useEventStream, type StreamEvent } from '../hooks';
import { Badge, Card, ErrorBanner, fmtTime, type Tone } from '../ui';

const RISK_TONE: Record<string, Tone> = { low: 'ok', medium: 'warn', high: 'bad' };

function fmtObserved(v: number | null | undefined, unit?: string): string {
  if (v === null || v === undefined || Number.isNaN(v)) return 'n/d';
  return `${Math.round(v * 1000) / 1000}${unit ? ` ${unit}` : ''}`;
}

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

  const onEvent = useCallback((e: StreamEvent) => setLive((l) => [e, ...l].slice(0, 30)), []);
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
    try {
      const { experimentId } = await api.runChaos(token, scenario);
      setRunning(await api.experiment(experimentId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const busy = running !== null && running.status !== 'FINISHED' && running.status !== 'DIRTY';
  const shown = running ?? history[0] ?? null;

  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_1fr]">
      <Card title="Escenarios de caos (CH-01…CH-10)">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <label htmlFor="chaos-token" className="text-sm text-slate-400">
            X-Chaos-Token
          </label>
          <input
            id="chaos-token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm"
          />
        </div>
        <ErrorBanner error={error} what="chaos-autoscaler" />
        <ul className="space-y-2">
          {scenarios.map((s) => (
            <li key={s.id} className="rounded border border-slate-800 bg-slate-950/40 p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  <span className="font-mono text-sky-300">{s.id}</span> {s.name}
                </span>
                <span className="flex items-center gap-2">
                  <Badge tone={RISK_TONE[s.risk] ?? 'muted'}>{s.risk}</Badge>
                  <button
                    type="button"
                    disabled={busy || token.length === 0}
                    onClick={() => void run(s.id)}
                    aria-label={`Ejecutar ${s.id}: ${s.name}`}
                    className="rounded bg-rose-700 px-2 py-1 text-xs font-medium text-white hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Ejecutar
                  </button>
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-400">{s.description}</p>
              <p className="mt-0.5 font-mono text-[11px] text-slate-500">{s.implementation}</p>
            </li>
          ))}
        </ul>
      </Card>

      <div className="space-y-4">
        <Card
          title={shown ? `Experimento ${shown.scenario}` : 'Experimento'}
          right={
            shown ? (
              <span className="flex items-center gap-2">
                <Badge tone={shown.status === 'DIRTY' ? 'bad' : shown.status === 'FINISHED' ? 'muted' : 'info'}>
                  {shown.status}
                </Badge>
                {shown.verdict && <Badge tone={shown.verdict === 'PASS' ? 'ok' : 'bad'}>{shown.verdict}</Badge>}
              </span>
            ) : undefined
          }
        >
          {!shown && <p className="text-sm text-slate-500">Ningún experimento todavía.</p>}
          {shown && (
            <>
              <table className="mb-3 w-full text-left text-xs">
                <caption className="sr-only">Aserciones del experimento</caption>
                <thead className="uppercase text-slate-400">
                  <tr>
                    <th scope="col" className="py-1">
                      Aserción
                    </th>
                    <th scope="col" className="py-1 text-right">
                      Observado
                    </th>
                    <th scope="col" className="py-1 text-right">
                      Esperado
                    </th>
                    <th scope="col" className="py-1 text-right">
                      <span className="sr-only">Resultado</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.assertions.map((a) => (
                    <tr key={a.id} className="border-t border-slate-800">
                      <td className="py-1 pr-2">{a.description}</td>
                      <td className="py-1 text-right font-mono">{fmtObserved(a.observed, a.unit)}</td>
                      <td className="py-1 text-right font-mono text-slate-400">
                        {a.op} {a.threshold}
                        {a.unit ? ` ${a.unit}` : ''}
                      </td>
                      <td className="py-1 pl-2 text-right">{a.pass === undefined ? '…' : a.pass ? '✓' : '✗'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {shown.error && <p className="mb-2 text-xs text-rose-300">error: {shown.error}</p>}
              <h3 className="mb-1 text-xs font-semibold uppercase text-slate-400">Timeline</h3>
              <ol className="space-y-0.5 font-mono text-xs">
                {shown.timeline.map((t, i) => (
                  <li key={`${t.type}-${i}`} className="flex gap-2">
                    <span className="w-16 shrink-0 text-right text-slate-500">
                      +{(t.monotonicMs / 1000).toFixed(2)} s
                    </span>
                    <span className="text-sky-300">{t.type}</span>
                    <span className="truncate text-slate-400" title={JSON.stringify(t.data)}>
                      {JSON.stringify(t.data)}
                    </span>
                  </li>
                ))}
              </ol>
              {shown.artifactPath && <p className="mt-2 text-xs text-slate-500">artefacto: {shown.artifactPath}</p>}
            </>
          )}
        </Card>
        <Card title="Eventos en vivo" right={<Badge tone={connected ? 'ok' : 'warn'}>{connected ? 'SSE' : '…'}</Badge>}>
          {live.length === 0 ? (
            <p className="text-sm text-slate-500">Los eventos del experimento aparecerán aquí.</p>
          ) : (
            <ul className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-xs" aria-live="polite">
              {live.map((e) => (
                <li key={e.id} className="flex gap-2">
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
          <ul className="space-y-1 text-xs">
            {history.slice(0, 12).map((h) => (
              <li key={h.experimentId}>
                <button
                  type="button"
                  onClick={() => setRunning(h)}
                  className="flex w-full justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-slate-800"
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
  );
}
