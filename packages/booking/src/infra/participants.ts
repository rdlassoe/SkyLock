import { HEADER, ProblemError, type HttpClient, type HttpResponse, type Logger, type RequestContext } from '@skylock/shared';
import { createHash } from 'node:crypto';
import type { Ack, BillingPort, BillingStatus, PricingPort, SeatLockPort, SeatStatus, Vote } from '../domain/ports.js';

interface ProblemBody {
  code?: string;
  detail?: string;
}

const codeOf = (r: HttpResponse): string => (r.body as ProblemBody | null)?.code ?? `HTTP_${r.status}`;
const detailOf = (r: HttpResponse): string => (r.body as ProblemBody | null)?.detail ?? '';

/** Error de transporte ⇒ voto/ack "no disponible" (nunca excepción hacia el dominio). */
function transportFailure(err: unknown): { code: string; detail: string } {
  const e = err as { name?: string; code?: string; message?: string };
  return { code: e.name === 'TimeoutError' ? 'TIMEOUT' : (e.code ?? 'TRANSPORT'), detail: e.message ?? String(err) };
}

/**
 * Readiness con histéresis: pasa a "no listo" solo tras `threshold` sondeos fallidos SEGUIDOS.
 * Un único timeout de 300 ms (pausa de GC, pico de carga) ya no provoca una ráfaga de 503
 * DEPENDENCY_UNAVAILABLE durante un periodo de sondeo completo (hallazgo F7, CH-03 / R-15).
 */
export class ReadinessGate {
  private ok = false;
  private failures = 0;

  constructor(private readonly threshold = 2) {}

  get ready(): boolean {
    return this.ok;
  }

  success(): void {
    this.ok = true;
    this.failures = 0;
  }

  failure(): void {
    this.failures++;
    if (this.failures >= this.threshold) this.ok = false;
  }
}

/**
 * Cliente de seat-lock: escribe en el líder conocido y sigue como máximo un 307 (RF-SEAT-08),
 * actualizando el líder cacheado. Lee el líder de `/v1/cluster/state` para la readiness.
 */
export class HttpSeatLock implements SeatLockPort {
  private leaderBase: string | null = null;
  private readonly gate = new ReadinessGate();

  constructor(
    private readonly http: HttpClient,
    private readonly urls: string[],
    private readonly logger: Logger,
  ) {}

  ready(): boolean {
    return this.gate.ready;
  }

  /** Sondeo periódico: líder acordado y alcanzable. */
  async refresh(): Promise<void> {
    for (const u of this.urls) {
      try {
        const r = await this.http.request<{ role: string; leaderId: number | null }>({ method: 'GET', url: `${u}/v1/cluster/state`, timeoutMs: 300 });
        if (r.status === 200 && r.body.role === 'LEADER') {
          this.leaderBase = u;
          this.gate.success();
          return;
        }
      } catch (err) {
        this.logger.debug({ url: u, err: (err as Error).message }, 'seat-lock replica unreachable');
      }
    }
    this.gate.failure();
  }

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, timeoutMs: number, ctx?: RequestContext): Promise<HttpResponse> {
    const base = this.leaderBase ?? this.urls[0] ?? '';
    try {
      let r = await this.http.request({ method, url: `${base}${path}`, timeoutMs, ...(body !== undefined ? { body } : {}), ...(ctx ? { ctx } : {}) });
      if (r.status === 307) {
        const loc = r.headers.location;
        const target = Array.isArray(loc) ? loc[0] : loc;
        if (!target) return r;
        this.leaderBase = new URL(target).origin;
        r = await this.http.request({ method, url: target, timeoutMs, ...(body !== undefined ? { body } : {}), ...(ctx ? { ctx } : {}) });
      }
      return r;
    } catch (err) {
      this.leaderBase = null; // redescubrir en la próxima llamada
      throw err;
    }
  }

  async lock(ctx: RequestContext | undefined, req: { txId: string; eventId: string; seatIds: string[]; ttlMs: number }, timeoutMs: number): Promise<Vote> {
    try {
      const r = await this.call('POST', '/v1/locks', req, timeoutMs, ctx);
      if (r.status === 201) {
        const token = (r.body as { fencingToken?: string | null }).fencingToken;
        // Un "sí" sin token es una violación del protocolo: votarlo como no evita commits imposibles.
        if (!token) {
          return { ok: false, kind: 'unavailable', code: 'PROTOCOL_VIOLATION', status: 201, detail: 'lock granted without fencing token' };
        }
        return { ok: true, fencingToken: token };
      }
      const kind = r.status === 409 || r.status === 400 || r.status === 404 ? 'rejected' : 'unavailable';
      return { ok: false, kind, code: codeOf(r), status: r.status, detail: detailOf(r) };
    } catch (err) {
      return { ok: false, kind: 'unavailable', status: null, ...transportFailure(err) };
    }
  }

  private async ack(
    method: 'POST' | 'DELETE',
    path: string,
    body: unknown,
    timeoutMs: number,
    accept: (responseBody: unknown) => boolean = () => true,
  ): Promise<Ack> {
    try {
      const r = await this.call(method, path, body, timeoutMs);
      if (r.status === 200 && accept(r.body)) return { ok: true, status: 200 };
      if (r.status === 200)
        return { ok: false, permanent: false, code: 'CONFIRM_NOT_APPLIED', status: 200, detail: 'state is not SOLD' };
      const code = codeOf(r);
      if (r.status === 404 && code === 'UNKNOWN_TX') return { ok: false, permanent: false, code, status: 404, detail: detailOf(r) };
      // STALE_FENCING_TOKEN: el lock se perdió (lease vencido y reasignado/expirado) ⇒ promesa rota.
      // 400: la petición nunca será válida; reintentarla para siempre dejaría la tx atascada (hallazgo F5).
      return { ok: false, permanent: code === 'STALE_FENCING_TOKEN' || r.status === 400, code, status: r.status, detail: detailOf(r) };
    } catch (err) {
      return { ok: false, permanent: false, status: null, ...transportFailure(err) };
    }
  }

  confirm(txId: string, token: string, timeoutMs: number): Promise<Ack> {
    // Defensa en profundidad (regresión final, CH-07): un 200 solo cuenta si el asiento quedó SOLD;
    // otro estado es resultado incierto ⇒ el commit se reintenta con el mismo txId.
    return this.ack('POST', `/v1/locks/${txId}/confirm`, { fencingToken: token }, timeoutMs, (b) => (b as { state?: string } | null)?.state === 'SOLD');
  }

  renew(txId: string, token: string, ttlMs: number, timeoutMs: number): Promise<Ack> {
    return this.ack('POST', `/v1/locks/${txId}/renew`, { fencingToken: token, ttlMs }, timeoutMs);
  }

  release(txId: string, token: string | null, timeoutMs: number): Promise<Ack> {
    return this.ack('DELETE', `/v1/locks/${txId}`, { fencingToken: token, reason: '2pc abort' }, timeoutMs);
  }

  compensate(txId: string, token: string, reason: string, timeoutMs: number): Promise<Ack> {
    return this.ack('POST', `/v1/locks/${txId}/compensate`, { fencingToken: token, reason }, timeoutMs);
  }

  async status(txId: string, timeoutMs: number): Promise<SeatStatus | null> {
    try {
      const r = await this.call('GET', `/internal/tx/${txId}`, undefined, timeoutMs);
      return r.status === 200 ? (r.body as SeatStatus) : null;
    } catch {
      return null; // desconocido: el recovery reintentará
    }
  }
}

/** Cliente de billing a través del alias móvil `billing` (ADR-0006). */
export class HttpBilling implements BillingPort {
  private readonly gate = new ReadinessGate();

  constructor(
    private readonly http: HttpClient,
    private readonly base: string,
  ) {}

  ready(): boolean {
    return this.gate.ready;
  }

  async refresh(): Promise<void> {
    try {
      const r = await this.http.request<{ role: string }>({ method: 'GET', url: `${this.base}/v1/replication/state`, timeoutMs: 300 });
      if (r.status === 200 && r.body.role === 'PRIMARY') this.gate.success();
      else this.gate.failure();
    } catch {
      this.gate.failure(); // alias sin primario alcanzable (p. ej. durante un failover)
    }
  }

  async authorize(ctx: RequestContext | undefined, txId: string, amountCents: number, timeoutMs: number): Promise<Vote> {
    try {
      const r = await this.http.request({ method: 'POST', url: `${this.base}/v1/authorizations`, body: { txId, amountCents }, timeoutMs, ...(ctx ? { ctx } : {}) });
      if (r.status === 201) return { ok: true, authId: (r.body as { authId: string }).authId };
      const kind = r.status === 400 || codeOf(r) === 'IDEMPOTENCY_KEY_REUSE' ? 'rejected' : 'unavailable';
      return { ok: false, kind, code: codeOf(r), status: r.status, detail: detailOf(r) };
    } catch (err) {
      return { ok: false, kind: 'unavailable', status: null, ...transportFailure(err) };
    }
  }

  private async ack(path: string, body: unknown, timeoutMs: number): Promise<HttpResponse | { error: { code: string; detail: string } }> {
    try {
      return await this.http.request({ method: 'POST', url: `${this.base}${path}`, timeoutMs, ...(body !== undefined ? { body } : {}) });
    } catch (err) {
      return { error: transportFailure(err) };
    }
  }

  private toAck(r: HttpResponse | { error: { code: string; detail: string } }): Ack {
    if ('error' in r) return { ok: false, permanent: false, status: null, ...r.error };
    if (r.status === 200) return { ok: true, status: 200 };
    const code = r.status === 404 ? 'UNKNOWN_TX' : codeOf(r);
    // HOLD_EXPIRED: el hold caducó/anuló ⇒ ya no se puede capturar (promesa rota). NOT_PRIMARY/STALE_EPOCH: failover en curso ⇒ transitorio.
    return { ok: false, permanent: code === 'HOLD_EXPIRED' || r.status === 400, code, status: r.status, detail: detailOf(r) };
  }

  async capture(authId: string, timeoutMs: number): Promise<Ack & { receiptId?: string }> {
    const r = await this.ack(`/v1/authorizations/${authId}/capture`, undefined, timeoutMs);
    const a = this.toAck(r);
    return a.ok && !('error' in r) ? { ...a, receiptId: (r.body as { receiptId: string }).receiptId } : a;
  }

  async void(authId: string, timeoutMs: number): Promise<Ack> {
    return this.toAck(await this.ack(`/v1/authorizations/${authId}/void`, undefined, timeoutMs));
  }

  async refund(authId: string, reason: string, timeoutMs: number): Promise<Ack> {
    return this.toAck(await this.ack(`/v1/authorizations/${authId}/refund`, { reason }, timeoutMs));
  }

  async status(txId: string, timeoutMs: number): Promise<BillingStatus | null> {
    try {
      const r = await this.http.request<BillingStatus>({ method: 'GET', url: `${this.base}/internal/tx/${txId}`, timeoutMs });
      return r.status === 200 ? r.body : null;
    } catch {
      return null; // desconocido: el recovery reintentará
    }
  }
}

/**
 * Cliente de pricing con afinidad de réplica por txId (mitiga R-05: el mismo delta no se aplica
 * en dos réplicas) y caché de último precio (≤ 30 s) si ninguna réplica responde a tiempo.
 */
export class HttpPricing implements PricingPort {
  private readonly cache = new Map<string, { price: number; at: number }>();

  constructor(
    private readonly http: HttpClient,
    private readonly replicas: string[],
    private readonly now: () => number,
    private readonly cacheTtlMs = 30_000,
  ) {}

  private order(txId: string): string[] {
    const h = createHash('sha256').update(txId).digest().readUInt32BE(0);
    const start = h % this.replicas.length;
    return this.replicas.map((_, i) => this.replicas[(start + i) % this.replicas.length] as string);
  }

  async quote(ctx: RequestContext | undefined, txId: string, eventId: string, seatsPerZone: Record<string, number>, timeoutMs: number) {
    const perZone: Record<string, number> = {};
    let total = 0;
    for (const [zone, count] of Object.entries(seatsPerZone)) {
      let price: number | null = null;
      for (const base of this.order(txId)) {
        try {
          const r = await this.http.request<{ currentPrice: number }>({
            method: 'POST',
            url: `${base}/v1/pricing/${encodeURIComponent(eventId)}/demand`,
            body: { zone, delta: count },
            headers: { [HEADER.idempotencyKey]: `${txId}:${zone}` },
            timeoutMs,
            ...(ctx ? { ctx } : {}),
          });
          if (r.status === 200) price = r.body.currentPrice;
          break; // 4xx también es respuesta definitiva de la réplica: no se reintenta en otra
        } catch (err) {
          if (err instanceof ProblemError && err.code === 'DEADLINE_EXCEEDED') break;
          // fallo de transporte: probar la siguiente réplica
        }
      }
      const key = `${eventId}|${zone}`;
      if (price !== null) this.cache.set(key, { price, at: this.now() });
      else {
        const c = this.cache.get(key);
        if (c && this.now() - c.at <= this.cacheTtlMs) price = c.price;
      }
      if (price === null) return null;
      perZone[zone] = price;
      total += price * count;
    }
    return { totalCents: total, perZone };
  }
}
