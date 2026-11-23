import { HEADER, type HttpClient } from '@skylock/shared';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { BillingNodeStatus, BillingProbe } from './failover.js';

/**
 * Resolución con c-ares y timeout propio. Motivo (medido en F4): cuando un contenedor se detiene
 * su nombre desaparece del DNS de Docker y `getaddrinfo` tarda ~2.6 s en fallar, sin poder
 * abortarse y ocupando el threadpool de libuv: el failover tardaba >10 s en detectar la caída.
 * Con c-ares, "nombre inexistente" ⇒ fallo en ≤ timeout ⇒ nodo no sano.
 */
export async function resolveHost(resolver: Resolver, host: string, timeoutMs: number): Promise<string> {
  if (isIP(host)) return host;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`DNS timeout for ${host}`), { code: 'ETIMEOUT' })),
      timeoutMs,
    );
  });
  try {
    const ips = await Promise.race([resolver.resolve4(host), timeout]);
    const ip = ips[0];
    if (!ip) throw Object.assign(new Error(`no A record for ${host}`), { code: 'ENOTFOUND' });
    return ip;
  } finally {
    clearTimeout(timer);
  }
}

/** Sonda HTTP de los nodos de billing (URLs directas `billing-primary`/`billing-passive`, no el alias). */
export class HttpBillingProbe implements BillingProbe {
  constructor(
    private readonly http: HttpClient,
    private readonly nodes: Record<string, string>,
    private readonly chaosToken: string,
    private readonly dnsTimeoutMs = 250,
  ) {}

  /** URL con la IP ya resuelta (el cliente HTTP no vuelve a pasar por getaddrinfo). */
  private async url(node: number, path: string): Promise<string> {
    const base = this.nodes[String(node)];
    if (!base) throw new Error(`unknown billing node ${node}`);
    const u = new URL(base);
    // Resolver nuevo por consulta: uno de vida larga cachearía la IP vieja de un contenedor
    // recreado durante el TTL de Docker (600 s) — ver createCaresLookup en @skylock/shared.
    u.hostname = await resolveHost(
      new Resolver({ timeout: this.dnsTimeoutMs, tries: 1 }),
      u.hostname,
      this.dnsTimeoutMs,
    );
    return `${u.origin}${path}`;
  }

  async ready(node: number, timeoutMs: number): Promise<boolean> {
    try {
      const r = await this.http.request({ method: 'GET', url: await this.url(node, '/health/ready'), timeoutMs });
      return r.status === 200;
    } catch {
      return false; // caído / inalcanzable / timeout: cuenta como fallo de salud
    }
  }

  async state(node: number, timeoutMs: number): Promise<BillingNodeStatus | null> {
    try {
      const r = await this.http.request<BillingNodeStatus>({
        method: 'GET',
        url: await this.url(node, '/v1/replication/state'),
        timeoutMs,
      });
      return r.status === 200 ? r.body : null;
    } catch {
      return null; // nodo no alcanzable
    }
  }

  private async post(node: number, path: string, body: unknown): Promise<unknown> {
    const r = await this.http.request({
      method: 'POST',
      url: await this.url(node, path),
      body,
      headers: { [HEADER.chaosToken]: this.chaosToken },
      timeoutMs: 2000,
    });
    if (r.status !== 200) throw new Error(`${path} on billing ${node} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }

  async promote(node: number, epoch: number, failoverStartedAt: number): Promise<BillingNodeStatus> {
    return (await this.post(node, '/internal/promote', { epoch, failoverStartedAt })) as BillingNodeStatus;
  }

  async demote(node: number, epoch: number): Promise<void> {
    await this.post(node, '/internal/demote', { epoch });
  }

  async solo(node: number, epoch: number): Promise<void> {
    await this.post(node, '/internal/solo', { epoch });
  }
}
