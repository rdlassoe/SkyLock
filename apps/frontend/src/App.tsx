import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api';
import { useEventStream, useNow, usePolling, type StreamEvent } from './hooks';
import { ago, Icon, LiveDot, ToastProvider, useToast, type Tone } from './ui';
import { ChaosView } from './views/ChaosView';
import { MetricsView } from './views/MetricsView';
import { PricingView } from './views/PricingView';
import { SeatsView } from './views/SeatsView';
import { TopologyView } from './views/TopologyView';
import { TraceView } from './views/TraceView';

const TABS = [
  { id: 'seats', label: 'Asientos', icon: 'seats' },
  { id: 'pricing', label: 'Precios', icon: 'pricing' },
  { id: 'trace', label: 'Traza', icon: 'trace' },
  { id: 'topology', label: 'Topología', icon: 'topology' },
  { id: 'chaos', label: 'Caos', icon: 'chaos' },
  { id: 'metrics', label: 'Métricas', icon: 'metrics' },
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

/** Eventos del clúster que merecen una notificación, con su texto (null = no notificar). */
type Notice = { tone: Tone; title: string; body?: string } | null;
const str = (v: unknown, d = '?'): string => (v === undefined || v === null ? d : String(v));
const NOTIFY: Record<string, (e: StreamEvent) => Notice> = {
  leader_elected: (e) =>
    e.service === 'seat-lock'
      ? {
          tone: 'ok',
          title: `Nuevo líder: seat-lock-${str(e.data.leaderId, e.nodeId)}`,
          body: `término ${str(e.data.term)}`,
        }
      : null,
  election_started: () => ({ tone: 'warn', title: 'Elección de líder en curso' }),
  read_only_entered: (e) => ({
    tone: 'warn',
    title: `seat-lock-${e.nodeId} pasa a SOLO LECTURA`,
    body: 'sin quórum de mayoría',
  }),
  billing_failover: (e) =>
    e.data.phase === 'solo'
      ? { tone: 'warn', title: 'billing en modo solitario', body: 'el pasivo no responde' }
      : e.service === 'billing'
        ? {
            tone: 'warn',
            title: `Failover: billing-${str(e.data.newPrimary, e.nodeId)} es primario`,
            body: `epoch ${str(e.data.epoch)}`,
          }
        : null,
  double_charge_prevented: () => ({ tone: 'ok', title: 'Doble cobro evitado', body: 'primario zombi rechazado' }),
  node_killed: (e) => ({ tone: 'bad', title: 'Nodo detenido', body: str(e.data.container, e.nodeId) }),
  healed: (e) => ({ tone: 'ok', title: 'Restaurado', body: str(e.data.container, 'red y nodos normalizados') }),
  chaos_started: (e) => ({
    tone: 'info',
    title: `Caos ${str(e.data.scenario, '')} iniciado`,
    body: str(e.data.name, ''),
  }),
  chaos_finished: (e) => ({
    tone: e.data.verdict === 'PASS' ? 'ok' : 'bad',
    title: `Caos ${str(e.data.scenario, '')}: ${str(e.data.verdict, 'terminado')}`,
  }),
};

function ClusterStrip({ onOpen }: { onOpen: () => void }) {
  const cluster = usePolling(api.cluster, 2000);
  const c = cluster.data;
  const pills: { label: string; value: string; tone: Tone }[] = c
    ? [
        {
          label: 'seat-lock',
          value: c.seatLock.leaderId ? `líder ${c.seatLock.leaderId} · T${c.seatLock.term}` : 'sin líder',
          tone: c.seatLock.mode === 'WRITABLE' && c.seatLock.leaderId ? 'ok' : 'warn',
        },
        {
          label: 'pricing',
          value: c.pricing.converged ? 'convergido' : 'convergiendo',
          tone: c.pricing.converged ? 'ok' : 'warn',
        },
        {
          label: 'billing',
          value: c.billing.primaryNode ? `primario ${c.billing.primaryNode} · e${c.billing.epoch}` : 'sin primario',
          tone: c.billing.primaryNode ? 'ok' : 'bad',
        },
        {
          label: 'booking',
          value: c.booking.ready ? (c.booking.indoubt ? `${c.booking.indoubt} in-doubt` : 'listo') : 'no listo',
          tone: c.booking.ready ? (c.booking.indoubt ? 'warn' : 'ok') : 'bad',
        },
      ]
    : [];
  const color: Record<Tone, string> = {
    ok: 'border-emerald-500/30 text-emerald-200',
    warn: 'border-amber-500/40 text-amber-200',
    bad: 'border-rose-500/50 text-rose-200',
    info: 'border-sky-500/30 text-sky-200',
    muted: 'border-slate-600 text-slate-300',
  };
  return (
    <button
      type="button"
      onClick={onOpen}
      title="Abrir topología"
      className="flex flex-wrap items-center gap-1.5 rounded-xl text-left"
    >
      {cluster.error && !c && (
        <span className="rounded-full border border-rose-500/50 px-2.5 py-1 text-xs text-rose-200">
          clúster inalcanzable
        </span>
      )}
      {!c && !cluster.error && <span className="skeleton h-6 w-72 rounded-full" />}
      {pills.map((p) => (
        <span
          key={p.label}
          className={`flex items-center gap-1.5 rounded-full border bg-slate-900/70 px-2.5 py-1 text-xs transition-colors duration-500 hover:bg-slate-800 ${color[p.tone]}`}
        >
          <LiveDot tone={p.tone} />
          <span className="text-slate-400">{p.label}</span>
          <span className="font-mono">{p.value}</span>
        </span>
      ))}
    </button>
  );
}

function Shell() {
  const [{ tab, tx }, setRoute] = useState(readHash);
  const [eventId, setEventId] = useState(readEvent);
  const [eventInput, setEventInput] = useState(eventId);
  const [help, setHelp] = useState(false);
  const [lastEvent, setLastEvent] = useState<StreamEvent | null>(null);
  const meta = usePolling(api.edgeMeta, 5000);
  const toast = useToast();
  const now = useNow(1000);

  useEffect(() => {
    const onHash = () => setRoute(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const go = useCallback((t: TabId, txId = '') => {
    window.location.hash = txId ? `${t}/${txId}` : t;
  }, []);

  // Atajos de teclado: 1–6 cambian de vista, ? muestra la ayuda.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing =
        el &&
        ((el.tagName === 'INPUT' &&
          !['checkbox', 'radio', 'range', 'button', 'submit'].includes((el as HTMLInputElement).type)) ||
          el.tagName === 'TEXTAREA' ||
          el.isContentEditable);
      if (typing) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const n = Number(e.key);
      const t = TABS[n - 1];
      if (n >= 1 && t) go(t.id);
      else if (e.key === '?') setHelp((h) => !h);
      else if (e.key === 'Escape') setHelp(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go]);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      setLastEvent(e);
      const n = NOTIFY[e.type]?.(e);
      if (n) toast({ ...n, action: { label: 'ver topología', onClick: () => go('topology') } });
    },
    [toast, go],
  );
  const { connected } = useEventStream(
    [
      ...Object.keys(NOTIFY),
      'seat_sold',
      'lock_acquired',
      'tx_phase',
      'price_updated',
      'gossip_converged',
      'circuit_state_changed',
    ],
    onEvent,
  );

  const applyEvent = (id: string) => {
    setEventId(id);
    toast({ tone: 'info', title: `Evento: ${id}` });
    try {
      localStorage.setItem('skylock.eventId', id);
    } catch {
      // preferencia local opcional
    }
  };

  // Indicador deslizante bajo la pestaña activa (medido, funciona también con scroll horizontal).
  const activeIdx = TABS.findIndex((t) => t.id === tab);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const el = tabRefs.current[activeIdx];
      if (el) setIndicator({ left: el.parentElement?.offsetLeft ?? 0, width: el.offsetWidth });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [activeIdx]);

  return (
    <div className="mx-auto max-w-7xl px-4 py-4 sm:px-6">
      <header className="mb-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="grid h-10 w-10 place-items-center rounded-xl bg-gradient-to-br from-sky-500 to-violet-600 shadow-lg shadow-sky-900/40">
              <Icon name="shield" className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight">
                Sky<span className="text-sky-400">Lock</span>{' '}
                <span className="text-sm font-normal text-slate-400">· Panel de operaciones</span>
              </h1>
              <p className="flex items-center gap-2 text-xs text-slate-400" aria-live="polite">
                <LiveDot tone={connected ? 'ok' : 'warn'} />
                {connected ? 'en vivo' : 'reconectando'} · edge{' '}
                {meta.data
                  ? `v${meta.data.version} (${meta.data.buildSha})`
                  : meta.error
                    ? `sin conexión: ${meta.error}`
                    : '…'}
                {lastEvent && (
                  <span className="hidden truncate text-slate-500 sm:inline">
                    · último evento <span className="font-mono text-slate-300">{lastEvent.type}</span>{' '}
                    {ago(lastEvent.ts, now)}
                  </span>
                )}
              </p>
            </div>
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
              list="known-events"
              value={eventInput}
              onChange={(e) => setEventInput(e.target.value)}
              className="w-40 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm transition focus:border-sky-500"
            />
            <datalist id="known-events">
              <option value="demo-panel" />
              <option value="concierto-2026" />
            </datalist>
            <button
              type="submit"
              className="rounded-lg border border-slate-700 px-2 py-1 text-sm transition hover:border-sky-500 hover:bg-slate-800"
            >
              Cambiar
            </button>
            <button
              type="button"
              onClick={() => setHelp(true)}
              aria-label="Atajos de teclado"
              className="grid h-8 w-8 place-items-center rounded-lg border border-slate-700 text-sm text-slate-400 transition hover:border-sky-500 hover:text-slate-100"
            >
              ?
            </button>
          </form>
        </div>
        <ClusterStrip onOpen={() => go('topology')} />
      </header>

      <nav aria-label="Vistas" className="mb-4 overflow-x-auto">
        <ul className="relative flex gap-1 rounded-xl border border-slate-800 bg-slate-900/60 p-1" role="tablist">
          {indicator && (
            <li
              aria-hidden="true"
              className="absolute bottom-1 top-1 rounded-lg bg-sky-500/15 ring-1 ring-sky-500/40 transition-all duration-300 ease-out"
              style={indicator}
            />
          )}
          {TABS.map((t, i) => (
            <li key={t.id} role="presentation" className="relative flex-1">
              <button
                ref={(el) => {
                  tabRefs.current[i] = el;
                }}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => go(t.id)}
                className={`flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm transition-colors ${tab === t.id ? 'text-sky-200' : 'text-slate-400 hover:text-slate-100'}`}
              >
                <Icon name={t.icon} />
                <span>{t.label}</span>
                <kbd className="hidden rounded border border-slate-700 px-1 text-[10px] text-slate-500 lg:inline">
                  {i + 1}
                </kbd>
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <main key={tab} className="animate-fade-in">
        {tab === 'seats' && <SeatsView eventId={eventId} onTrace={(id) => go('trace', id)} />}
        {tab === 'pricing' && <PricingView eventId={eventId} />}
        {tab === 'trace' && <TraceView txId={tx} setTxId={(id) => go('trace', id)} />}
        {tab === 'topology' && <TopologyView />}
        {tab === 'chaos' && <ChaosView />}
        {tab === 'metrics' && <MetricsView />}
      </main>

      {help && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Atajos de teclado"
          className="fixed inset-0 z-40 grid place-items-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={() => setHelp(false)}
        >
          <div
            className="w-full max-w-sm animate-pop rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-3 font-semibold">Atajos de teclado</h2>
            <ul className="space-y-1.5 text-sm">
              {TABS.map((t, i) => (
                <li key={t.id} className="flex justify-between">
                  <span className="text-slate-300">{t.label}</span>
                  <kbd className="rounded border border-slate-700 px-1.5 font-mono text-xs">{i + 1}</kbd>
                </li>
              ))}
              <li className="flex justify-between">
                <span className="text-slate-300">Mostrar / ocultar esta ayuda</span>
                <kbd className="rounded border border-slate-700 px-1.5 font-mono text-xs">?</kbd>
              </li>
            </ul>
            <button
              type="button"
              onClick={() => setHelp(false)}
              className="mt-4 w-full rounded-lg bg-sky-600 py-1.5 text-sm text-white hover:bg-sky-500"
            >
              Cerrar
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
