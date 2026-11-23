import { ADMIN_TOKEN, http, seatLockLeaderPort, tryHttp, waitFor } from './harness.js';

export interface ZoneSpec {
  zone: string;
  rows: number;
  seatsPerRow: number;
  basePriceCents: number;
}

export const PRICING_URLS = ['http://localhost:7201', 'http://localhost:7202', 'http://localhost:7203'];

/**
 * Crea un evento en seat-lock (vía el líder) y su precio base en pricing, y espera a que el
 * precio sea visible en las 3 réplicas (gossip). Idempotente: si el evento ya existe, lo reutiliza.
 */
export async function seedEvent(
  eventId: string,
  name: string,
  zones: ZoneSpec[],
): Promise<{ created: boolean; seats: number; convergeMs: number }> {
  const leader = await seatLockLeaderPort();
  // seat-lock crea eventos de forma idempotente (mismo layout ⇒ 201 otra vez; distinto ⇒ 409), así
  // que para informar "existente" hay que mirar antes.
  const existing = await tryHttp<{ capacity: number }>(
    'GET',
    `http://localhost:${leader}/v1/events/${eventId}/seats`,
    undefined,
    2000,
  );
  const r = await http<{ seats?: number; code?: string; detail?: string }>(
    'POST',
    `http://localhost:${leader}/v1/events`,
    { eventId, name, zones: zones.map(({ zone, rows, seatsPerRow }) => ({ zone, rows, seatsPerRow })) },
    { 'x-admin-token': ADMIN_TOKEN },
    5000,
  );
  if (r.status !== 201)
    throw new Error(`seed seat-lock ${eventId} → ${r.status} ${r.json.code ?? ''} ${r.json.detail ?? ''}`);
  const created = existing?.status !== 200;
  const seats = r.json.seats ?? existing?.json.capacity ?? 0;
  for (const z of zones) {
    const p = await http(
      'POST',
      `${PRICING_URLS[0]}/v1/pricing/${eventId}/rebase`,
      { zone: z.zone, basePrice: z.basePriceCents },
      { 'x-admin-token': ADMIN_TOKEN },
    );
    if (p.status !== 200) throw new Error(`rebase ${eventId}/${z.zone} → ${p.status}`);
  }
  const { ms } = await waitFor(
    `precio de ${eventId} en las 3 réplicas`,
    async () => {
      const all = await Promise.all(
        PRICING_URLS.map((u) =>
          tryHttp<{ zones: { zone: string; basePrice: number }[] }>('GET', `${u}/v1/pricing/${eventId}`),
        ),
      );
      const ok = all.every(
        (v) =>
          v?.status === 200 &&
          zones.every((z) => v.json.zones.some((x) => x.zone === z.zone && x.basePrice === z.basePriceCents)),
      );
      return ok ? true : null;
    },
    10_000,
    50,
  );
  return { created, seats, convergeMs: ms };
}
