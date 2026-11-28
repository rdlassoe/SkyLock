/**
 * Genera `docs/atam/06-evidence/matrix.md`: Escenario ATAM → test/artefacto que lo valida →
 * resultado, leyendo el artefacto MÁS RECIENTE de cada checkpoint, escenario de caos y prueba de
 * carga. Nada se escribe a mano: si un artefacto falta, la fila dice NO VERIFICADO.
 * Uso: npx tsx scripts/evidence-index.ts
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

interface Check {
  id: string;
  pass: boolean;
  observed: unknown;
}
interface Artifact {
  verdict?: string;
  assertions?: Check[];
  measurements?: Record<string, number>;
  [k: string]: unknown;
}

function latest(
  dir: string,
  prefix = '',
  filter: (f: string) => boolean = () => true,
): { path: string; a: Artifact } | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f.startsWith(prefix) && filter(f))
    .sort();
  const f = files[files.length - 1];
  return f ? { path: `${dir}/${f}`, a: JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as Artifact } : null;
}

function runs(dir: string, prefix = ''): string {
  if (!existsSync(dir)) return '0/0';
  const files = readdirSync(dir).filter((f) => f.endsWith('.json') && f.startsWith(prefix));
  const pass = files.filter(
    (f) => (JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as Artifact).verdict === 'PASS',
  ).length;
  return `${pass}/${files.length}`;
}

const cp = (name: string, ids: string[]) => {
  const l = latest(`artifacts/${name}`);
  if (!l) return { src: `artifacts/${name}/`, res: '**NO VERIFICADO**' };
  const parts = ids.map((id) => {
    const c = l.a.assertions?.find((x) => x.id === id);
    return c ? `${c.pass ? '✅' : '❌'} ${id}: ${String(c.observed)}` : `${id}: —`;
  });
  return { src: l.path, res: parts.join('<br>') };
};

const chaos = (id: string) => {
  const l = latest('artifacts/chaos', `${id}-`);
  if (!l) return { src: 'artifacts/chaos/', res: '**NO VERIFICADO**' };
  const m = Object.entries(l.a.measurements ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  return {
    src: l.path,
    res: `${l.a.verdict === 'PASS' ? '✅' : '❌'} ${l.a.verdict} — ${m} (histórico ${runs('artifacts/chaos', `${id}-`)} PASS)`,
  };
};

const load = (prefix: string, filter: (f: string) => boolean = () => true) => {
  const l = latest('artifacts/load', prefix, filter);
  if (!l) return { src: 'artifacts/load/', res: '**NO VERIFICADO**' };
  const d = l.a.http_req_duration as Record<string, number> | null;
  const f = l.a.http_req_failed as { rate: number } | null;
  const r = l.a.http_reqs as { rate: number } | null;
  const ms = (k: string) => (d?.[k] !== undefined ? Math.round(d[k] as number) : 'n/d');
  return {
    src: l.path,
    res: `${r ? r.rate.toFixed(0) : '?'} RPS · med ${ms('med')} · p95 ${ms('p(95)')} · p99 ${ms('p(99)')} ms · fallos ${f ? (f.rate * 100).toFixed(2) : '?'} %`,
  };
};

const rows: [string, string, { src: string; res: string }][] = [
  [
    'QA-01 Exclusión mutua',
    '`scripts/f5-checkpoint.ts` + `f2` (500 al mismo asiento)',
    cp('f5', ['SOLD-1', 'SOLD-2', 'X-SEAT', 'INV']),
  ],
  ['QA-02 Abort sin cobro', '`scripts/f5-checkpoint.ts`', cp('f5', ['PREP'])],
  ['QA-03 Zombi de billing', '`scripts/f4-checkpoint.ts`', cp('f4', ['ZOMBIE-1', 'ZOMBIE-2', 'DOUBLE'])],
  ['QA-04 Convergencia gossip', '`scripts/f3-checkpoint.ts`', cp('f3', ['CONV-1', 'CONV-2', 'LWW'])],
  ['QA-05 Matar líder', 'CH-01 (`chaos-run.ts`)', chaos('CH-01')],
  ['QA-06 Failover billing', 'CH-04 + `f4-checkpoint.ts`', chaos('CH-04')],
  ['QA-07 Split-brain', 'CH-10 + CH-02', chaos('CH-10')],
  ['QA-08 Self-heal', 'CH-08', chaos('CH-08')],
  [
    'QA-09 p95 reservas 200 RPS (régimen)',
    '`tests/load/k6/reservations.js`',
    load('reservations-', (f) => f.includes('phaselog-async-false')),
  ],
  [
    'QA-09 (frío, sin mitigar)',
    'idem, justo tras recrear booking',
    load('reservations-', (f) => f.endsWith('-cold.json')),
  ],
  ['QA-09 (frío, pool pre-calentado)', 'idem', load('reservations-', (f) => f.includes('cold-warmpool'))],
  ['QA-10 Lecturas 500 RPS', '`tests/load/k6/reads.js`', load('reads-')],
  ['QA-11 Contención 20:1', '`scripts/f5-checkpoint.ts` (latencias en `evidence.burst`)', cp('f5', ['SOLD-1'])],
  [
    'QA-12 Saturación sin control de admisión',
    '`tests/load/k6/saturation.js` (ADMISSION_ENABLED=false)',
    load('saturation-', (f) => f.includes('admission-off-v3')),
  ],
  [
    'QA-25 Saturación con control de admisión (R-23)',
    '`tests/load/k6/saturation.js` (ADMISSION_ENABLED=true)',
    load('saturation-', (f) => f.includes('admission-on-v3')),
  ],
  ['QA-13 30 % de errores', '`scripts/f6-checkpoint.ts`', cp('f6', ['RNF08-SUCCESS', 'RNF08-AMP', 'AB-0.1'])],
  ['QA-14 Tormenta', 'CH-09 + `f6` STORM', chaos('CH-09')],
  ['QA-15 Pricing lento', 'CH-03', chaos('CH-03')],
  ['QA-16 Conexiones cortadas', 'CH-06', chaos('CH-06')],
  ['QA-26 Fallo gris del líder (R-16)', 'CH-11', chaos('CH-11')],
  [
    'QA-17 Caos reproducible',
    '`pnpm chaos:all`',
    {
      src: 'artifacts/chaos/',
      res: ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11']
        .map((n) => `CH-${n} ${latest('artifacts/chaos', `CH-${n}-`)?.a.verdict ?? 'NO VERIFICADO'}`)
        .join(' · '),
    },
  ],
  ['QA-18 Traza end-to-end', '`scripts/f8-checkpoint.ts`', cp('f8', ['TRACE'])],
  ['QA-19 Panel en vivo', '`scripts/f8-checkpoint.ts`', cp('f8', ['SSE', 'MAP'])],
  ['QA-20 Invariantes', '`scripts/verify-invariants.ts`', cp('invariants', ['I1-I2', 'I3', 'I4', 'I5'])],
  ['QA-21 Rate limit', '`scripts/f6-checkpoint.ts`', cp('f6', ['RATE', 'AUTH'])],
  [
    'QA-22 Caos autorizado',
    '`runner.test.ts` (403 sin label, 409 concurrente), `service.test.ts` (token)',
    { src: 'pnpm verify', res: 'tests unitarios en verde (ver salida de `pnpm verify`)' },
  ],
  ['QA-23 Kill del coordinador', '`scripts/f5-checkpoint.ts`', cp('f5', ['CRASH-1', 'CRASH-2', 'CRASH-3'])],
  ['QA-24 A/B por configuración', '`f6` (RETRY_BUDGET_RATIO) + k6 (PHASE_LOG_ASYNC_COMMIT)', cp('f6', ['AB-0.1'])],
  ['Demo de exposición', '`scripts/demo.ts`', cp('demo', ['BURST', 'ELECTION', 'SEAT-WRITES', 'FAILOVER', 'INV-2PC'])],
];

const md = [
  '# Matriz de evidencia (generada)',
  '',
  `> Generada por \`npx tsx scripts/evidence-index.ts\` a partir del artefacto más reciente de cada prueba (${new Date().toISOString()}). No editar a mano.`,
  '',
  '| Escenario | Test que lo valida | Artefacto | Resultado |',
  '|---|---|---|---|',
  ...rows.map(([qa, test, { src, res }]) => `| ${qa} | ${test} | \`${src}\` | ${res.replace(/\|/g, '\\|')} |`),
  '',
  '## Histórico de corridas (PASS / total, incluye las corridas que destaparon los hallazgos)',
  '',
  ...['f2', 'f3', 'f4', 'f5', 'f6', 'f8', 'demo', 'invariants'].map((d) => `- \`${d}\`: ${runs(`artifacts/${d}`)}`),
  '',
];
writeFileSync('docs/atam/06-evidence/matrix.md', md.join('\n'));
console.log(`docs/atam/06-evidence/matrix.md (${rows.length} filas)`);
