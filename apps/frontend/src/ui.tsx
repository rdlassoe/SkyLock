import {
  createContext,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { useTween } from './hooks';

export const TONE = {
  ok: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/40',
  warn: 'bg-amber-500/15 text-amber-300 ring-amber-500/40',
  bad: 'bg-rose-500/15 text-rose-300 ring-rose-500/40',
  info: 'bg-sky-500/15 text-sky-300 ring-sky-500/40',
  muted: 'bg-slate-500/15 text-slate-300 ring-slate-500/40',
} as const;

export type Tone = keyof typeof TONE;

const DOT: Record<Tone, string> = {
  ok: 'bg-emerald-400',
  warn: 'bg-amber-400',
  bad: 'bg-rose-400',
  info: 'bg-sky-400',
  muted: 'bg-slate-400',
};

export function Badge({ children, tone = 'muted', live }: { children: ReactNode; tone?: Tone; live?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 transition-colors duration-500 ${TONE[tone]}`}
    >
      {live && <LiveDot tone={tone} />}
      {children}
    </span>
  );
}

/** Punto con pulso: indica dato en vivo. */
export function LiveDot({ tone = 'ok' }: { tone?: Tone }) {
  return (
    <span className="relative inline-flex h-2 w-2">
      <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${DOT[tone]}`} />
      <span className={`relative inline-flex h-2 w-2 rounded-full ${DOT[tone]}`} />
    </span>
  );
}

export function Card({
  title,
  right,
  children,
  id,
  icon,
  className = '',
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
  id?: string;
  icon?: ReactNode;
  className?: string;
}) {
  const hid = id ?? `card-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <section
      aria-labelledby={hid}
      className={`animate-fade-in rounded-xl border border-slate-800/80 bg-slate-900/60 shadow-lg shadow-black/20 backdrop-blur transition-colors hover:border-slate-700 ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-4 py-3">
        <h2 id={hid} className="flex items-center gap-2 font-medium">
          {icon && <span className="text-sky-300">{icon}</span>}
          {title}
        </h2>
        {right !== undefined && <div className="text-sm text-slate-400">{right}</div>}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

export function ErrorBanner({ error, what }: { error: string | null; what: string }) {
  if (!error) return null;
  return (
    <p
      role="alert"
      className="mb-3 animate-fade-in rounded-lg border border-rose-900 bg-rose-950/40 px-3 py-2 text-sm text-rose-300"
    >
      Error consultando {what}: {error}
    </p>
  );
}

/** Número que se anima al cambiar. */
export function AnimatedNumber({
  value,
  format = (v) => String(Math.round(v)),
}: {
  value: number | null | undefined;
  format?: (v: number) => string;
}) {
  const target = value ?? 0;
  const v = useTween(target);
  if (value === null || value === undefined || Number.isNaN(value)) return <>—</>;
  return <>{format(v)}</>;
}

const TONE_TEXT: Record<Tone, string> = {
  bad: 'text-rose-300',
  warn: 'text-amber-300',
  ok: 'text-emerald-300',
  info: 'text-sky-300',
  muted: 'text-slate-100',
};

export function Stat({
  label,
  value,
  hint,
  tone,
  icon,
  children,
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  tone?: Tone;
  icon?: ReactNode;
  children?: ReactNode;
}) {
  const accent =
    tone === 'bad'
      ? 'from-rose-500/60'
      : tone === 'warn'
        ? 'from-amber-500/60'
        : tone === 'ok'
          ? 'from-emerald-500/50'
          : 'from-sky-500/40';
  return (
    <div className="group relative overflow-hidden rounded-xl border border-slate-800 bg-slate-950/50 p-3 transition hover:-translate-y-0.5 hover:border-slate-700">
      <div className={`absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r ${accent} to-transparent`} />
      <div className="flex items-center justify-between text-xs uppercase tracking-wide text-slate-400">
        {label}
        {icon && <span className="text-slate-500 transition group-hover:text-sky-300">{icon}</span>}
      </div>
      <div className={`mt-1 font-mono text-2xl tabular-nums ${TONE_TEXT[tone ?? 'muted']}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
      {children}
    </div>
  );
}

/** Barra de progreso animada. */
export function Bar({ value, tone = 'info', label }: { value: number; tone?: Tone; label?: string }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <div className={`h-full rounded-full transition-all duration-700 ${DOT[tone]}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Anillo de progreso (ocupación, aciertos…). */
export function Ring({
  value,
  size = 64,
  stroke = 7,
  tone = 'info',
  children,
}: {
  value: number;
  size?: number;
  stroke?: number;
  tone?: Tone;
  children?: ReactNode;
}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(1, value));
  const color = { ok: '#34d399', warn: '#fbbf24', bad: '#fb7185', info: '#38bdf8', muted: '#94a3b8' }[tone];
  return (
    <div className="relative inline-grid place-items-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="#1e293b" strokeWidth={stroke} fill="none" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={color}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct)}
          style={{ transition: 'stroke-dashoffset .8s cubic-bezier(.2,.8,.2,1)' }}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center text-center">{children}</div>
    </div>
  );
}

export function Skeleton({ className = 'h-4 w-full' }: { className?: string }) {
  return <div className={`skeleton rounded ${className}`} aria-hidden="true" />;
}

/** Serie temporal mínima en SVG (sin librerías): valores reales acumulados en el cliente. */
export function Sparkline({
  values,
  width = 160,
  height = 36,
  label,
  fill = true,
}: {
  values: number[];
  width?: number;
  height?: number;
  label: string;
  fill?: boolean;
}) {
  const gid = useId().replace(/:/g, '');
  if (values.length < 2) return <span className="text-xs text-slate-500">recogiendo datos…</span>;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const xy = values.map((v, i) => [i * step, height - 2 - ((v - min) / span) * (height - 4)] as const);
  const pts = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = xy[xy.length - 1] as readonly [number, number];
  return (
    <svg
      role="img"
      aria-label={label}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="overflow-visible"
    >
      <defs>
        <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.35" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      {fill && <polygon points={`0,${height} ${pts} ${width},${height}`} fill={`url(#${gid})`} />}
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx={last[0]} cy={last[1]} r="2.5" fill="currentColor" />
    </svg>
  );
}

/**
 * Gráfica de líneas interactiva: área con degradado, eje Y con mín/máx, línea de objetivo opcional
 * y cursor que muestra el valor exacto bajo el ratón.
 */
export function LineChart({
  points,
  label,
  color = '#38bdf8',
  height = 140,
  format = (v) => v.toFixed(1),
  target,
  targetLabel,
  zero = true,
}: {
  points: { ts: number; v: number }[];
  label: string;
  color?: string;
  height?: number;
  format?: (v: number) => string;
  target?: number;
  targetLabel?: string;
  /** Eje Y desde 0 (false = se ajusta al rango de los datos, útil para precios). */
  zero?: boolean;
}) {
  const gid = useId().replace(/:/g, '');
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 600;
  const H = height;
  const padL = 44;
  const padB = 16;
  if (points.length < 2)
    return (
      <div className="grid place-items-center text-xs text-slate-500" style={{ height }}>
        recogiendo datos…
      </div>
    );
  const vals = points.map((p) => p.v);
  let max = Math.max(...vals, target ?? -Infinity);
  let min = Math.min(...vals, zero ? 0 : Infinity);
  if (max === min) {
    max = min + Math.max(1, Math.abs(min) * 0.05);
    if (!zero) min -= Math.max(1, Math.abs(min) * 0.05);
  }
  const pad = (max - min) * 0.1;
  max += pad;
  min = zero ? Math.max(0, min) : min - pad;
  const x = (i: number) => padL + (i / (points.length - 1)) * (W - padL - 4);
  const y = (v: number) => 4 + (1 - (v - min) / (max - min)) * (H - padB - 8);
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const hp = hover !== null ? points[hover] : null;

  const onMove = (ev: MouseEvent<SVGSVGElement>) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const px = ((ev.clientX - box.left) / box.width) * W;
    const i = Math.round(((px - padL) / (W - padL - 4)) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, i)));
  };

  return (
    <div className="relative">
      <svg
        ref={ref}
        role="img"
        aria-label={label}
        viewBox={`0 0 ${W} ${H}`}
        className="w-full cursor-crosshair select-none"
        style={{ height }}
        preserveAspectRatio="none"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.35" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 0.5, 1].map((k) => {
          const v = min + (max - min) * k;
          return (
            <g key={k}>
              <line x1={padL} x2={W} y1={y(v)} y2={y(v)} stroke="#1e293b" strokeDasharray="3 4" />
              <text x={padL - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill="#64748b">
                {format(v)}
              </text>
            </g>
          );
        })}
        {target !== undefined && (
          <g>
            <line x1={padL} x2={W} y1={y(target)} y2={y(target)} stroke="#f43f5e" strokeDasharray="6 4" opacity=".7" />
            <text x={W - 4} y={y(target) - 4} textAnchor="end" fontSize="10" fill="#fb7185">
              {targetLabel ?? `objetivo ${format(target)}`}
            </text>
          </g>
        )}
        <polygon points={`${x(0)},${H - padB} ${line} ${x(points.length - 1)},${H - padB}`} fill={`url(#${gid})`} />
        <polyline points={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
        {hp && hover !== null && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={4} y2={H - padB} stroke="#94a3b8" strokeDasharray="2 3" />
            <circle cx={x(hover)} cy={y(hp.v)} r="4" fill={color} stroke="#020617" strokeWidth="2" />
          </g>
        )}
      </svg>
      {hp && hover !== null && (
        <div
          className="pointer-events-none absolute top-0 rounded-md border border-slate-700 bg-slate-900/95 px-2 py-1 font-mono text-xs shadow-lg"
          style={{
            left: `${(x(hover) / W) * 100}%`,
            transform: `translateX(${hover > points.length / 2 ? '-110%' : '10%'})`,
          }}
        >
          <div style={{ color }}>{format(hp.v)}</div>
          <div className="text-slate-500">{fmtTime(hp.ts)}</div>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────────── Notificaciones ───────────────────────────── */

export interface Toast {
  id: number;
  tone: Tone;
  title: string;
  body?: string;
  action?: { label: string; onClick: () => void };
}

const ToastCtx = createContext<(t: Omit<Toast, 'id'>) => void>(() => undefined);
export const useToast = () => useContext(ToastCtx);

const TOAST_ICON: Record<Tone, string> = { ok: '✓', warn: '!', bad: '✕', info: 'i', muted: '•' };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = ++seq.current;
      // Sin duplicados: varios nodos pueden emitir el mismo hecho casi a la vez.
      setToasts((list) => (list.some((x) => x.title === t.title) ? list : [...list.slice(-4), { ...t, id }]));
      setTimeout(() => dismiss(id), t.tone === 'bad' ? 8000 : 5000);
    },
    [dismiss],
  );
  const value = useMemo(() => push, [push]);
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role="status"
            className={`pointer-events-auto flex animate-toast-in gap-3 rounded-xl border border-slate-700 bg-slate-900/95 p-3 shadow-2xl shadow-black/40 backdrop-blur`}
          >
            <span
              className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-bold ring-1 ${TONE[t.tone]}`}
            >
              {TOAST_ICON[t.tone]}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">{t.title}</div>
              {t.body && <div className="mt-0.5 break-words text-xs text-slate-400">{t.body}</div>}
              {t.action && (
                <button
                  type="button"
                  onClick={() => {
                    t.action?.onClick();
                    dismiss(t.id);
                  }}
                  className="mt-1 text-xs text-sky-300 hover:underline"
                >
                  {t.action.label} →
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              aria-label="Cerrar notificación"
              className="h-6 w-6 shrink-0 rounded text-slate-500 hover:bg-slate-800 hover:text-slate-200"
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ───────────────────────────── Iconos (SVG en línea) ───────────────────────────── */

const ICONS = {
  seats: 'M5 11V6a2 2 0 012-2h10a2 2 0 012 2v5M3 11h18v5H3zM6 16v3M18 16v3',
  pricing: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  trace: 'M4 6h10M4 12h16M4 18h7',
  topology:
    'M12 5a2 2 0 100-4 2 2 0 000 4zM5 21a2 2 0 100-4 2 2 0 000 4zM19 21a2 2 0 100-4 2 2 0 000 4zM12 5v6M12 11l-6 6M12 11l6 6',
  chaos: 'M13 2L4 14h7l-1 8 9-12h-7z',
  metrics: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  clock: 'M12 7v5l3 2M12 21a9 9 0 110-18 9 9 0 010 18z',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  play: 'M7 4l13 8-13 8z',
  dice: 'M5 4h14a1 1 0 011 1v14a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1zM8.5 8.5h.01M15.5 15.5h.01M12 12h.01',
  x: 'M6 6l12 12M18 6L6 18',
} as const;

export function Icon({ name, className = 'h-4 w-4' }: { name: keyof typeof ICONS; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export const fmtMs = (v: number | null | undefined): string =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : `${Math.round(v)} ms`;
export const fmtTime = (ts: number): string => new Date(ts).toLocaleTimeString('es-CO', { hour12: false });
export const ago = (ts: number, now: number): string => {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  return s < 60 ? `hace ${s} s` : `hace ${Math.floor(s / 60)} min`;
};
