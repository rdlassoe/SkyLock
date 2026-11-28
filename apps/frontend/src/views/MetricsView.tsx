import { useEffect, useRef, useState } from 'react';
import { api, type MetricsSummary } from '../api';
import { usePolling } from '../hooks';
import { AnimatedNumber, Card, ErrorBanner, fmtMs, Icon, LineChart, Ring, Stat } from '../ui';

interface Point {
  ts: number;
  p95: number;
  rps: number;
  errRate: number;
  amplification: number;
}

const MAX_WINDOW = 300;
const WINDOWS = [30, 60, 120, 300] as const;
const P95_TARGET = 400; // RNF-02: p95 < 400 ms a 200 RPS en régimen

/**
 * Métricas del edge (`/v1/metrics/summary`, derivadas de su registro Prometheus real).
 * Las tasas se calculan en el cliente como deltas entre muestras consecutivas.
 */
export function MetricsView() {
  const m = usePolling(api.metrics, 1000);
  const prev = useRef<MetricsSummary | null>(null);
  const [series, setSeries] = useState<Point[]>([]);
  const [win, setWin] = useState<(typeof WINDOWS)[number]>(120);

  useEffect(() => {
    const cur = m.data;
    if (!cur) return;
    const p = prev.current;
    prev.current = cur;
    if (!p || cur.ts <= p.ts) return;
    const dt = (cur.ts - p.ts) / 1000;
    const dReq = cur.reservations.count - p.reservations.count;
    const dErr = cur.reservations.errors5xx - p.reservations.errors5xx;
    const dClient = cur.clientRequests - p.clientRequests;
    const dUp = cur.upstreamAttempts - p.upstreamAttempts;
    setSeries((s) =>
      [
        ...s,
        {
          ts: cur.ts,
          p95: cur.reservations.p95Ms ?? 0,
          rps: dClient / dt,
          errRate: dReq > 0 ? dErr / dReq : 0,
          amplification: dClient > 0 ? dUp / dClient : 1,
        },
      ].slice(-MAX_WINDOW),
    );
  }, [m.data]);

  const d = m.data;
  const shown = series.slice(-win);
  const last = series[series.length - 1];
  const p95 = d?.reservations.p95Ms ?? null;
  const fmt1 = (v: number) => v.toFixed(1);

  return (
    <div className="space-y-4">
      <ErrorBanner error={m.error} what="/v1/metrics/summary" />

      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        <Card title="Salud de reservas" icon={<Icon name="shield" />}>
          <div className="flex flex-col items-center gap-3">
            <Ring
              value={p95 === null ? 0 : Math.min(1, p95 / (P95_TARGET * 2))}
              tone={p95 === null ? 'muted' : p95 <= P95_TARGET ? 'ok' : p95 <= P95_TARGET * 2 ? 'warn' : 'bad'}
              size={150}
              stroke={12}
            >
              <div>
                <div className="font-mono text-2xl">
                  <AnimatedNumber value={p95} format={(v) => `${Math.round(v)}`} />
                </div>
                <div className="text-[10px] uppercase text-slate-400">p95 ms</div>
                <div className="text-[10px] text-slate-500">objetivo &lt; {P95_TARGET}</div>
              </div>
            </Ring>
            <div className="grid w-full grid-cols-3 gap-2 text-center text-xs">
              <div className="rounded-lg bg-slate-950/50 py-1.5">
                <div className="text-slate-500">p50</div>
                <div className="font-mono">{fmtMs(d?.reservations.p50Ms)}</div>
              </div>
              <div className="rounded-lg bg-slate-950/50 py-1.5">
                <div className="text-slate-500">p95</div>
                <div className="font-mono">{fmtMs(d?.reservations.p95Ms)}</div>
              </div>
              <div className="rounded-lg bg-slate-950/50 py-1.5">
                <div className="text-slate-500">p99</div>
                <div className="font-mono">{fmtMs(d?.reservations.p99Ms)}</div>
              </div>
            </div>
            <p className="text-center text-[11px] text-slate-500">Histograma acumulado del edge desde su arranque.</p>
          </div>
        </Card>

        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
          <Stat
            label="Peticiones/s"
            icon={<Icon name="bolt" />}
            value={<AnimatedNumber value={last?.rps ?? null} format={fmt1} />}
            hint="todas las rutas, delta entre muestras"
          />
          <Stat
            label="Errores 5xx"
            icon={<Icon name="x" />}
            value={last ? <AnimatedNumber value={last.errRate * 100} format={(v) => `${v.toFixed(1)} %`} /> : '—'}
            tone={last && last.errRate > 0.05 ? 'bad' : 'ok'}
            hint="de las reservas, último segundo"
          />
          <Stat
            label="Amplificación"
            icon={<Icon name="metrics" />}
            value={last ? <AnimatedNumber value={last.amplification} format={(v) => `${v.toFixed(2)}×`} /> : '—'}
            hint="intentos upstream / petición"
            tone={last && last.amplification > 1.5 ? 'warn' : undefined}
          />
          <Stat
            label="Invariantes"
            icon={<Icon name="shield" />}
            value={d?.invariantViolations === 0 ? '✓ 0' : (d?.invariantViolations ?? '—')}
            tone={d?.invariantViolations ? 'bad' : 'ok'}
            hint="violaciones detectadas"
          />
          <Stat label="Tx in-doubt" value={d?.bookingIndoubt ?? '—'} tone={d?.bookingIndoubt ? 'warn' : 'ok'} />
          <Stat label="Circuitos abiertos" value={d?.circuitsOpen ?? '—'} tone={d?.circuitsOpen ? 'warn' : 'ok'} />
          <Stat label="Nodos expulsados" value={d?.ejected ?? '—'} tone={d?.ejected ? 'warn' : 'ok'} />
          <Stat
            label="Admisión (R-23)"
            icon={<Icon name="shield" />}
            value={d?.admission?.enabled ? <AnimatedNumber value={d.admission.limit ?? null} format={fmt1} /> : 'off'}
            hint={
              d?.admission?.enabled
                ? `límite en vuelo · ${d.admission.inflight ?? 0} ahora · ${d.admission.rejected ?? 0} rechazadas (503)`
                : 'control de admisión desactivado'
            }
            tone={d?.admission?.rejected ? 'warn' : undefined}
          />
          <Stat
            label="Retry budget"
            value={<AnimatedNumber value={d?.retryBudgetTokens ?? null} format={fmt1} />}
            hint={`agotado ${d?.retriesBudgetExhausted ?? 0} veces`}
          />
        </div>
      </div>

      <div className="flex items-center justify-end gap-1 text-xs">
        <span className="mr-1 text-slate-500">ventana</span>
        {WINDOWS.map((w) => (
          <button
            key={w}
            type="button"
            onClick={() => setWin(w)}
            aria-pressed={win === w}
            className={`rounded-full px-2.5 py-0.5 ring-1 transition ${win === w ? 'bg-sky-500/20 text-sky-200 ring-sky-500/50' : 'text-slate-400 ring-slate-700 hover:text-slate-100'}`}
          >
            {w < 60 ? `${w} s` : `${w / 60} min`}
          </button>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card title="p95 de reservas">
          <LineChart
            points={shown.map((p) => ({ ts: p.ts, v: p.p95 }))}
            label="Serie de p95 de reservas"
            color="#38bdf8"
            format={(v) => `${Math.round(v)} ms`}
            target={P95_TARGET}
            targetLabel={`RNF-02 · ${P95_TARGET} ms`}
          />
        </Card>
        <Card title="Peticiones por segundo">
          <LineChart
            points={shown.map((p) => ({ ts: p.ts, v: p.rps }))}
            label="Serie de peticiones por segundo"
            color="#34d399"
            format={fmt1}
          />
        </Card>
        <Card title="Tasa de error 5xx (reservas)">
          <LineChart
            points={shown.map((p) => ({ ts: p.ts, v: p.errRate * 100 }))}
            label="Serie de tasa de error"
            color="#fb7185"
            format={(v) => `${v.toFixed(1)}%`}
            target={5}
            targetLabel="5 %"
          />
        </Card>
        <Card title="Amplificación de reintentos">
          <LineChart
            points={shown.map((p) => ({ ts: p.ts, v: p.amplification }))}
            label="Serie de amplificación"
            color="#fbbf24"
            format={(v) => `${v.toFixed(2)}×`}
            target={1.5}
            targetLabel="RNF-08 · 1.5×"
          />
        </Card>
      </div>

      <Card title="Totales del edge">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {d &&
            (
              [
                ['peticiones cliente', d.clientRequests],
                ['intentos upstream', d.upstreamAttempts],
                ['reintentos', d.retries],
                ['rate limited', d.rateLimited],
                ['reservas', d.reservations.count],
                ['reservas 5xx', d.reservations.errors5xx],
                ['lecturas asientos', d.seatsRead.count],
                ['lecturas precio', d.pricingRead.count],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-lg bg-slate-950/50 px-3 py-2">
                <dt className="text-[11px] text-slate-400">{k}</dt>
                <dd className="font-mono text-lg tabular-nums">
                  <AnimatedNumber value={v} format={(x) => Math.round(x).toLocaleString('es-CO')} />
                </dd>
              </div>
            ))}
        </dl>
      </Card>
    </div>
  );
}
