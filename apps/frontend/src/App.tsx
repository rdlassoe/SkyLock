import { useEffect, useState } from 'react';
import { api } from './api';
import { usePolling } from './hooks';
import { ChaosView } from './views/ChaosView';
import { MetricsView } from './views/MetricsView';
import { PricingView } from './views/PricingView';
import { SeatsView } from './views/SeatsView';
import { TopologyView } from './views/TopologyView';
import { TraceView } from './views/TraceView';

const TABS = [
  { id: 'seats', label: 'Asientos' },
  { id: 'pricing', label: 'Precios' },
  { id: 'trace', label: 'Traza' },
  { id: 'topology', label: 'Topología' },
  { id: 'chaos', label: 'Caos' },
  { id: 'metrics', label: 'Métricas' },
] as const;
type TabId = (typeof TABS)[number]['id'];

const DEFAULT_EVENT = 'demo-panel';

function readHash(): { tab: TabId; tx: string } {
  const [tab, tx] = window.location.hash.replace(/^#/, '').split('/');
  return { tab: (TABS.find((t) => t.id === tab)?.id ?? 'seats') as TabId, tx: tx ?? '' };
}

function readEvent(): string {
  try {
    return localStorage.getItem('skylock.eventId') ?? DEFAULT_EVENT;
  } catch {
    return DEFAULT_EVENT; // almacenamiento bloqueado: se usa el evento por defecto
  }
}

export function App() {
  const [{ tab, tx }, setRoute] = useState(readHash);
  const [eventId, setEventId] = useState(readEvent);
  const [eventInput, setEventInput] = useState(eventId);
  const meta = usePolling(api.edgeMeta, 5000);

  useEffect(() => {
    const onHash = () => setRoute(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const go = (t: TabId, txId = '') => {
    window.location.hash = txId ? `${t}/${txId}` : t;
  };

  const applyEvent = (id: string) => {
    setEventId(id);
    try {
      localStorage.setItem('skylock.eventId', id);
    } catch {
      // preferencia local opcional
    }
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-4 sm:px-6">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">SkyLock · Panel de operaciones</h1>
          <p className="text-xs text-slate-400" aria-live="polite">
            edge{' '}
            {meta.data
              ? `v${meta.data.version} (${meta.data.buildSha})`
              : meta.error
                ? `sin conexión: ${meta.error}`
                : '…'}{' '}
            · todos los datos provienen de las APIs reales
          </p>
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (eventInput.trim()) applyEvent(eventInput.trim());
          }}
        >
          <label htmlFor="event-id" className="text-xs text-slate-400">
            Evento
          </label>
          <input
            id="event-id"
            value={eventInput}
            onChange={(e) => setEventInput(e.target.value)}
            className="w-40 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm"
          />
          <button type="submit" className="rounded border border-slate-700 px-2 py-1 text-sm hover:bg-slate-800">
            Cambiar
          </button>
        </form>
      </header>

      <nav aria-label="Vistas" className="mb-4 overflow-x-auto">
        <ul className="flex gap-1 border-b border-slate-800" role="tablist">
          {TABS.map((t) => (
            <li key={t.id} role="presentation">
              <button
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => go(t.id)}
                className={`whitespace-nowrap border-b-2 px-3 py-2 text-sm ${tab === t.id ? 'border-sky-400 text-sky-300' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
              >
                {t.label}
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <main>
        {tab === 'seats' && <SeatsView eventId={eventId} onTrace={(id) => go('trace', id)} />}
        {tab === 'pricing' && <PricingView eventId={eventId} />}
        {tab === 'trace' && <TraceView txId={tx} setTxId={(id) => go('trace', id)} />}
        {tab === 'topology' && <TopologyView />}
        {tab === 'chaos' && <ChaosView />}
        {tab === 'metrics' && <MetricsView />}
      </main>
    </div>
  );
}
