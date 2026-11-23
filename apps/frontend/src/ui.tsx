import type { ReactNode } from 'react';

export const TONE = {
  ok: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/40',
  warn: 'bg-amber-500/15 text-amber-300 ring-amber-500/40',
  bad: 'bg-rose-500/15 text-rose-300 ring-rose-500/40',
  info: 'bg-sky-500/15 text-sky-300 ring-sky-500/40',
  muted: 'bg-slate-500/15 text-slate-300 ring-slate-500/40',
} as const;

export type Tone = keyof typeof TONE;

export function Badge({ children, tone = 'muted' }: { children: ReactNode; tone?: Tone }) {
  return (
    <span className={`inline-flex items-center rounded px-2 py-0.5 text-xs font-medium ring-1 ${TONE[tone]}`}>
      {children}
    </span>
  );
}

export function Card({
  title,
  right,
  children,
  id,
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  const hid = id ?? `card-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <section aria-labelledby={hid} className="rounded-lg border border-slate-800 bg-slate-900/60">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
        <h2 id={hid} className="font-medium">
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
    <p role="alert" className="mb-3 rounded border border-rose-900 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
      Error consultando {what}: {error}
    </p>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: Tone }) {
  const color =
    tone === 'bad'
      ? 'text-rose-300'
      : tone === 'warn'
        ? 'text-amber-300'
        : tone === 'ok'
          ? 'text-emerald-300'
          : 'text-slate-100';
  return (
    <div className="rounded-md border border-slate-800 bg-slate-950/50 p-3">
      <div className="text-xs uppercase tracking-wide text-slate-400">{label}</div>
      <div className={`mt-1 font-mono text-2xl tabular-nums ${color}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

/** Serie temporal mínima en SVG (sin librerías): valores reales acumulados en el cliente. */
export function Sparkline({
  values,
  width = 160,
  height = 36,
  label,
}: {
  values: number[];
  width?: number;
  height?: number;
  label: string;
}) {
  if (values.length < 2) return <span className="text-xs text-slate-500">recogiendo datos…</span>;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const pts = values
    .map((v, i) => `${(i * step).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`)
    .join(' ');
  return (
    <svg
      role="img"
      aria-label={label}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="overflow-visible"
    >
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

export const fmtMs = (v: number | null | undefined): string =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : `${Math.round(v)} ms`;
export const fmtTime = (ts: number): string => new Date(ts).toLocaleTimeString('es-CO', { hour12: false });
