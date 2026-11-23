/**
 * `pnpm seed`: siembra los eventos de demostración (idempotente, se puede re-ejecutar).
 *   - `demo-panel`  (68 asientos): el que abre el panel por defecto.
 *   - `concierto-2026` (320 asientos): evento "grande" para la demo y las pruebas de carga.
 * Uso: npx tsx scripts/seed.ts
 */
import { seedEvent } from './lib/seed.js';

const EVENTS = [
  {
    eventId: 'demo-panel',
    name: 'Concierto demo',
    zones: [
      { zone: 'VIP', rows: 2, seatsPerRow: 10, basePriceCents: 25_000 },
      { zone: 'GENERAL', rows: 4, seatsPerRow: 12, basePriceCents: 9_000 },
    ],
  },
  {
    eventId: 'concierto-2026',
    name: 'Concierto SkyLock 2026',
    zones: [
      { zone: 'VIP', rows: 2, seatsPerRow: 10, basePriceCents: 25_000 },
      { zone: 'PLATEA', rows: 5, seatsPerRow: 20, basePriceCents: 12_000 },
      { zone: 'GENERAL', rows: 10, seatsPerRow: 20, basePriceCents: 6_000 },
    ],
  },
];

async function main(): Promise<void> {
  for (const e of EVENTS) {
    const r = await seedEvent(e.eventId, e.name, e.zones);
    console.log(
      `${r.created ? 'creado   ' : 'existente'}  ${e.eventId.padEnd(16)} ${String(r.seats).padStart(4)} asientos · precio convergido en 3 réplicas en ${r.convergeMs} ms`,
    );
  }
  console.log('\nPanel: http://localhost:3000  ·  API: http://localhost:8080');
}

main().catch((err: unknown) => {
  console.error(`seed falló: ${(err as Error).message}`);
  process.exitCode = 1;
});
