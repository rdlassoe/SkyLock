import { useCallback, useEffect, useRef, useState } from 'react';

export interface PollState<T> {
  data: T | null;
  error: string | null;
  updatedAt: number | null;
}

/**
 * Consulta periódica con cancelación. `deps` reinicia el ciclo (p. ej. al cambiar de evento) y
 * `bump` fuerza una lectura inmediata (lo usa el stream SSE para refrescar en < 500 ms).
 */
export function usePolling<T>(
  fetcher: ((signal: AbortSignal) => Promise<T>) | null,
  intervalMs: number,
  deps: unknown[] = [],
): PollState<T> & { bump: () => void } {
  const [state, setState] = useState<PollState<T>>({ data: null, error: null, updatedAt: null });
  const bumpRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!fetcher) return undefined;
    let active = true;
    let inflight: AbortController | null = null;
    const tick = async (): Promise<void> => {
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      const timeout = setTimeout(() => controller.abort(), Math.max(800, intervalMs * 2));
      try {
        const data = await fetcher(controller.signal);
        if (active) setState({ data, error: null, updatedAt: Date.now() });
      } catch (err) {
        if (active && !controller.signal.aborted)
          setState((s) => ({ ...s, error: err instanceof Error ? err.message : String(err) }));
      } finally {
        clearTimeout(timeout);
      }
    };
    bumpRef.current = () => void tick();
    void tick();
    const id = setInterval(() => void tick(), intervalMs);
    return () => {
      active = false;
      clearInterval(id);
      inflight?.abort();
    };
  }, [fetcher, intervalMs, ...deps]);

  const bump = useCallback(() => bumpRef.current(), []);
  return { ...state, bump };
}

export interface StreamEvent {
  id: string;
  type: string;
  service: string;
  nodeId: string;
  ts: number;
  traceId?: string;
  data: Record<string, unknown>;
}

/** Todos los tipos de evento que usa el panel: una sola conexión SSE compartida por todas las vistas. */
const ALL_TYPES = [
  'lock_acquired',
  'lock_released',
  'lock_expired',
  'seat_sold',
  'price_updated',
  'tx_phase',
  'election_started',
  'leader_elected',
  'leader_stepped_down',
  'read_only_entered',
  'gossip_converged',
  'billing_failover',
  'double_charge_prevented',
  'circuit_state_changed',
  'node_ejected',
  'healed',
  'node_killed',
  'service_started',
  'service_stopping',
  'chaos_started',
  'chaos_finished',
];

type Listener = (e: StreamEvent) => void;
const hub = {
  es: null as EventSource | null,
  listeners: new Set<Listener>(),
  connected: false,
  statusListeners: new Set<(c: boolean) => void>(),
  closeTimer: null as ReturnType<typeof setTimeout> | null,
};

function setConnected(c: boolean): void {
  hub.connected = c;
  for (const l of hub.statusListeners) l(c);
}

function ensureStream(): void {
  if (hub.closeTimer) {
    clearTimeout(hub.closeTimer);
    hub.closeTimer = null;
  }
  if (hub.es) return;
  const es = new EventSource(`/api/v1/stream?types=${encodeURIComponent(ALL_TYPES.join(','))}`);
  const listener = (msg: MessageEvent<string>) => {
    let e: StreamEvent;
    try {
      e = JSON.parse(msg.data) as StreamEvent;
    } catch {
      return; // frame malformado: se ignora (el siguiente evento llega igual)
    }
    for (const l of hub.listeners) l(e);
  };
  for (const t of ALL_TYPES) es.addEventListener(t, listener as EventListener);
  es.onopen = () => setConnected(true);
  es.onerror = () => setConnected(false);
  hub.es = es;
}

function releaseStream(): void {
  if (hub.listeners.size > 0 || hub.statusListeners.size > 0) return;
  // Cierre diferido: cambiar de pestaña no reabre la conexión.
  hub.closeTimer = setTimeout(() => {
    hub.es?.close();
    hub.es = null;
    setConnected(false);
  }, 2000);
}

/** Suscripción SSE al agregador del edge (`/v1/stream`), con reconexión automática del navegador. */
export function useEventStream(types: string[], onEvent: (e: StreamEvent) => void): { connected: boolean } {
  const [connected, setC] = useState(hub.connected);
  const handler = useRef(onEvent);
  handler.current = onEvent;
  const key = types.join(',');

  useEffect(() => {
    const wanted = new Set(key.split(','));
    const l: Listener = (e) => {
      if (wanted.has(e.type)) handler.current(e);
    };
    const s = (c: boolean) => setC(c);
    hub.listeners.add(l);
    hub.statusListeners.add(s);
    ensureStream();
    setC(hub.connected);
    return () => {
      hub.listeners.delete(l);
      hub.statusListeners.delete(s);
      releaseStream();
    };
  }, [key]);

  return { connected };
}

/** Reloj que avanza cada `ms` (cuentas atrás, "hace N s"). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Interpola un número hacia su nuevo valor (efecto contador). */
export function useTween(target: number, durationMs = 450): number {
  const [value, setValue] = useState(target);
  const from = useRef(target);
  const current = useRef(target);
  current.current = value;

  useEffect(() => {
    from.current = current.current;
    if (from.current === target || !Number.isFinite(target)) {
      setValue(target);
      return undefined;
    }
    const start = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / durationMs);
      const eased = 1 - (1 - k) ** 3;
      setValue(from.current + (target - from.current) * eased);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs]);

  return value;
}

/**
 * Detecta qué claves cambiaron de valor entre renders y las marca durante `ms` (para destellos).
 * Devuelve el conjunto de claves "recién cambiadas".
 */
export function useChangeFlash(entries: [string, string][], ms = 1200): Set<string> {
  const prev = useRef(new Map<string, string>());
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const sig = entries.map(([k, v]) => `${k}=${v}`).join('|');

  useEffect(() => {
    const changed: string[] = [];
    const seen = prev.current.size > 0;
    for (const [k, v] of entries) {
      const old = prev.current.get(k);
      if (seen && old !== undefined && old !== v) changed.push(k);
      prev.current.set(k, v);
    }
    if (changed.length === 0) return;
    setFlashing((f) => new Set([...f, ...changed]));
    // Sin cleanup a propósito: si llega otro cambio antes de `ms`, este temporizador igual apaga
    // sus claves (React 18 ignora el setState tras desmontar).
    setTimeout(
      () =>
        setFlashing((f) => {
          const n = new Set(f);
          for (const k of changed) n.delete(k);
          return n;
        }),
      ms,
    );
  }, [sig]);

  return flashing;
}
