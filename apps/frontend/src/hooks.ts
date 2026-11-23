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

/** Suscripción SSE al agregador del edge (`/v1/stream`), con reconexión automática del navegador. */
export function useEventStream(types: string[], onEvent: (e: StreamEvent) => void): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const handler = useRef(onEvent);
  handler.current = onEvent;
  const key = types.join(',');

  useEffect(() => {
    const es = new EventSource(`/api/v1/stream?types=${encodeURIComponent(key)}`);
    const listener = (msg: MessageEvent<string>) => {
      try {
        handler.current(JSON.parse(msg.data) as StreamEvent);
      } catch {
        // frame malformado: se ignora (el siguiente evento llega igual)
      }
    };
    for (const t of key.split(',')) es.addEventListener(t, listener as EventListener);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [key]);

  return { connected };
}
