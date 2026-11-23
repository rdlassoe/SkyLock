import { useEffect, useRef, useState } from 'react';
import { api, type MetricsSummary } from '../api';
import { usePolling } from '../hooks';
import { Card, ErrorBanner, fmtMs, Sparkline, Stat } from '../ui';

interface Point {
  ts: number;
  p95: number;
  rps: number;
  errRate: number;
  amplification: number;
}

const WINDOW = 120;

/**
 * Métricas del edge (`/v1/metrics/summary`, derivadas de su registro Prometheus real).
 * Las tasas se calculan en el cliente como deltas entre muestras consecutivas.
 */
export function MetricsView() {
  const m = usePolling(api.metrics, 1000);
  const prev = useRef<MetricsSummary | null>(null);
  const [series, setSeries] = useState<Point[]>([]);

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
          rps: dReq / dt,
          errRate: dReq > 0 ? dErr / dReq : 0,
          amplification: dClient > 0 ? dUp / dClient : 0,
        },
      ].slice(-WINDOW),
    );
  }, [m.data]);

  const d = m.data;
  const last = series[series.length - 1];
  return (
    <div className="space-y-4">
      <ErrorBanner error={m.error} what="/v1/metrics/summary" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
        <Stat label="Reservas p50" value={fmtMs(d?.reservations.p50Ms)} hint="histograma del edge" />
        <Stat
          label="Reservas p95"
          value={fmtMs(d?.reservations.p95Ms)}
          tone={(d?.reservations.p95Ms ?? 0) > 2000 ? 'warn' : undefined}
          hint="RNF-02 objetivo < 2 s"
        />
        <Stat label="Reservas p99" value={fmtMs(d?.reservations.p99Ms)} />
        <Stat label="Reservas/s" value={last ? last.rps.toFixed(1) : '—'} hint="delta entre muestras" />
        <Stat
          label="Errores 5xx (ventana)"
          value={last ? `${(last.errRate * 100).toFixed(1)} %` : '—'}
          tone={last && last.errRate > 0.05 ? 'bad' : 'ok'}
        />
        <Stat
          label="Amplificación"
          value={last ? `${last.amplification.toFixed(2)}×` : '—'}
          hint="intentos upstream / petición"
          tone={last && last.amplification > 1.5 ? 'warn' : undefined}
        />
        <Stat
          label="Violaciones de invariantes"
          value={d?.invariantViolations ?? '—'}
          tone={d?.invariantViolations ? 'bad' : 'ok'}
          hint="/v1/audit/invariants"
        />
        <Stat label="Tx in-doubt" value={d?.bookingIndoubt ?? '—'} tone={d?.bookingIndoubt ? 'warn' : 'ok'} />
        <Stat label="Circuitos abiertos" value={d?.circuitsOpen ?? '—'} tone={d?.circuitsOpen ? 'warn' : 'ok'} />
        <Stat label="Nodos expulsados" value={d?.ejected ?? '—'} tone={d?.ejected ? 'warn' : 'ok'} />
        <Stat
          label="Retry budget"
          value={d ? d.retryBudgetTokens.toFixed(1) : '—'}
          hint={`agotado ${d?.retriesBudgetExhausted ?? 0} veces`}
        />
        <Stat label="Respuestas stale" value={d?.staleServed ?? '—'} hint="caché de pricing del edge" />
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <Card title="p95 de reservas">
          <div className="text-sky-300">
            <Sparkline values={series.map((p) => p.p95)} width={320} height={60} label="Serie de p95 de reservas" />
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Acumulado desde el arranque del edge (histograma), últimos {WINDOW} s.
          </p>
        </Card>
        <Card title="Tasa de error 5xx">
          <div className="text-rose-300">
            <Sparkline
              values={series.map((p) => p.errRate * 100)}
              width={320}
              height={60}
              label="Serie de tasa de error"
            />
          </div>
        </Card>
        <Card title="Amplificación de reintentos">
          <div className="text-amber-300">
            <Sparkline
              values={series.map((p) => p.amplification)}
              width={320}
              height={60}
              label="Serie de amplificación"
            />
          </div>
          <p className="mt-1 text-xs text-slate-500">Retry budget 0.5 ⇒ amplificación acotada ≈ 1.5× (ADR-0008).</p>
        </Card>
      </div>
      <Card title="Totales del edge">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-xs sm:grid-cols-4">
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
              <div key={k} className="flex justify-between gap-2">
                <dt className="text-slate-400">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
      </Card>
    </div>
  );
}
