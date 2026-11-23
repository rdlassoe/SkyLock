import { Resolver } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, request } from 'undici';
import type { Clock } from './clock.js';
import { outgoingHeaders, remainingMs, type RequestContext } from './context.js';
import { problems } from './problem.js';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Contexto de la petición entrante: aporta correlación, traceparent y deadline. */
  ctx?: RequestContext;
  /** Timeout de este intento. Se recorta al presupuesto restante del deadline. */
  timeoutMs?: number;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: T;
}

/** Margen que se deja al llamador para serializar la respuesta antes de su propio deadline. */
const DEADLINE_SAFETY_MS = 10;

/**
 * Resolución DNS no bloqueante (c-ares) con timeout propio y caché corta.
 *
 * Hallazgo F7 (CH-01): `dns.lookup` usa `getaddrinfo` en el threadpool de libuv (4 hilos). Cuando
 * un contenedor muere su nombre tarda ~2.6 s en fallar en el DNS de Docker y esas consultas
 * colgadas ocupan TODOS los hilos: el resto de resoluciones del proceso (otras réplicas, Postgres)
 * hacían cola. En booking eso dejaba la sonda de readiness de seat-lock (300 ms) fallando 18 s
 * aunque ya había líder nuevo, y el pool de Postgres agotaba su `connectionTimeoutMillis`.
 * c-ares no usa el threadpool y aquí cada consulta tiene un único intento acotado.
 */
export function createCaresLookup(timeoutMs = 500, cacheMs = 1000): LookupFunction {
  const cache = new Map<string, { ip: string; at: number }>();
  const inflight = new Map<string, ((err: NodeJS.ErrnoException | null, ip?: string) => void)[]>();
  return (hostname, options, callback) => {
    const done = (err: NodeJS.ErrnoException | null, ip?: string) => {
      if (err || !ip)
        return callback(err ?? Object.assign(new Error(`no address for ${hostname}`), { code: 'ENOTFOUND' }), '', 4);
      // Node ≥ 20 (autoSelectFamily) pide `all: true` y espera un array.
      if ((options as { all?: boolean }).all)
        return (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
          { address: ip, family: 4 },
        ]);
      return callback(null, ip, 4);
    };
    if (isIP(hostname)) return done(null, hostname);
    if (hostname === 'localhost') return done(null, '127.0.0.1');
    const hit = cache.get(hostname);
    if (hit && Date.now() - hit.at < cacheMs) return done(null, hit.ip);
    // Una sola consulta en vuelo por nombre: las demás esperan su respuesta.
    const waiting = inflight.get(hostname);
    if (waiting) {
      waiting.push(done);
      return undefined;
    }
    inflight.set(hostname, [done]);
    // Canal c-ares NUEVO por consulta (hallazgo F10): c-ares ≥ 1.23 cachea respuestas según su TTL y
    // el DNS de Docker responde TTL 600 s. Con un Resolver de vida larga, un contenedor recreado
    // (IP nueva) seguía resolviéndose a la IP vieja durante minutos ⇒ booking "sin líder" tras
    // recrear seat-lock. La única caché es la nuestra, de `cacheMs`.
    new Resolver({ timeout: timeoutMs, tries: 1 }).resolve4(hostname, (err, ips) => {
      const ip = ips?.[0];
      if (!err && ip) cache.set(hostname, { ip, at: Date.now() });
      else cache.delete(hostname);
      const cbs = inflight.get(hostname) ?? [];
      inflight.delete(hostname);
      for (const cb of cbs) cb(err, ip);
    });
    return undefined;
  };
}

/** Error de timeout propio (mismo `name` que el de AbortSignal.timeout para que sea reintentable). */
export class HttpTimeoutError extends Error {
  override readonly name = 'TimeoutError';
  readonly code = 'UND_ERR_CONNECT_TIMEOUT';
  constructor(method: string, url: string, ms: number) {
    super(`${method} ${url} timed out after ${ms} ms`);
  }
}

/**
 * Cliente HTTP interno (§5.5): **nunca** espera sin timeout. El timeout efectivo es
 * `min(timeoutMs, deadline restante − margen)`; si no queda presupuesto ni se envía.
 * No sigue redirecciones (los 307 de seat-lock los decide el llamador) y no lanza por
 * status HTTP: el llamador interpreta 4xx/5xx; solo los errores de transporte lanzan.
 */
export class HttpClient {
  private readonly agent: Agent;

  constructor(
    private readonly clock: Clock,
    private readonly defaultTimeoutMs: number,
    agent?: Agent,
  ) {
    // connect.timeout: el default de undici (10 s) dominaba la detección de un peer cuyo contenedor
    // se detuvo (el SYN no recibe respuesta y el AbortSignal no interrumpe el connect). Medido en F4.
    this.agent =
      agent ??
      new Agent({
        // 60 s (< keepAliveTimeout de 72 s de Fastify, para no reutilizar un socket que el servidor
        // ya cerró). Con 10 s, una ráfaga tras un rato sin tráfico reabría todas las conexiones.
        keepAliveTimeout: 60_000,
        keepAliveMaxTimeout: 60_000,
        connections: 128,
        connect: { timeout: 1000, ...(process.env.DNS_MODE === 'system' ? {} : { lookup: createCaresLookup() }) },
      });
  }

  effectiveTimeout(req: Pick<HttpRequest, 'ctx' | 'timeoutMs'>): number {
    const wanted = req.timeoutMs ?? this.defaultTimeoutMs;
    const rem = req.ctx ? remainingMs(req.ctx, this.clock) : null;
    return rem === null ? wanted : Math.min(wanted, rem - DEADLINE_SAFETY_MS);
  }

  /**
   * Garantía dura del §5.5: la promesa se resuelve o rechaza como muy tarde en `timeout` ms,
   * aunque undici no respete la señal en alguna fase (p. ej. durante el connect TCP).
   */
  async request<T = unknown>(req: HttpRequest): Promise<HttpResponse<T>> {
    const timeout = this.effectiveTimeout(req);
    if (timeout <= 0) throw problems.deadlineExceeded(`No budget left to call ${req.method} ${req.url}`);
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new HttpTimeoutError(req.method, req.url, timeout);
        controller.abort(err);
        reject(err);
      }, timeout);
    });
    try {
      return await Promise.race([this.send<T>(req, controller.signal), guard]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async send<T>(req: HttpRequest, signal: AbortSignal): Promise<HttpResponse<T>> {
    const headers: Record<string, string> = {
      accept: 'application/json, application/problem+json',
      ...(req.ctx ? outgoingHeaders(req.ctx, this.clock) : {}),
      ...req.headers,
    };
    let payload: string | undefined;
    if (req.body !== undefined) {
      payload = JSON.stringify(req.body);
      headers['content-type'] = 'application/json';
    }
    const res = await request(req.url, {
      method: req.method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal,
      dispatcher: this.agent,
    });
    const contentType = String(res.headers['content-type'] ?? '');
    const text = await res.body.text();
    let body: unknown = text;
    if (contentType.includes('json') && text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch (err) {
        throw new Error(`Invalid JSON from ${req.url}: ${(err as Error).message}`, { cause: err });
      }
    }
    return { status: res.statusCode, headers: res.headers, body: body as T };
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}
