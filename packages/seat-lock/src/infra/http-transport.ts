import type { HttpClient } from '@skylock/shared';
import type { PeerTransport } from '../domain/ports.js';
import type {
  CoordinatorMsg,
  CoordinatorReply,
  ElectionMsg,
  ElectionReply,
  LogReadReply,
  NodeId,
  ReplicateMsg,
  ReplicateReply,
} from '../domain/types.js';

/** Respuesta HTTP no-200 de un peer: se trata igual que un fallo de red (el peer no participó). */
export class PeerHttpError extends Error {
  constructor(
    readonly status: number,
    url: string,
  ) {
    super(`peer responded ${status} for ${url}`);
    this.name = 'PeerHttpError';
  }
}

/**
 * Transporte HTTP entre réplicas. Las URLs de `PEERS` apuntan a los proxies dirigidos de
 * Toxiproxy (ADR-0007 §1), así que cortar `sl-3-1` corta solo el sentido 3 → 1.
 */
export class HttpPeerTransport implements PeerTransport {
  constructor(
    private readonly http: HttpClient,
    private readonly peers: Record<string, string>,
  ) {}

  private url(peer: NodeId, path: string): string {
    const base = this.peers[String(peer)];
    if (!base) throw new Error(`no URL for peer ${peer}`);
    return `${base}${path}`;
  }

  private async post<T>(peer: NodeId, path: string, body: unknown, timeoutMs: number): Promise<T> {
    const url = this.url(peer, path);
    const res = await this.http.request<T>({ method: 'POST', url, body, timeoutMs });
    if (res.status !== 200) throw new PeerHttpError(res.status, url);
    return res.body;
  }

  election(peer: NodeId, msg: ElectionMsg, timeoutMs: number): Promise<ElectionReply> {
    return this.post(peer, '/internal/election', msg, timeoutMs);
  }

  coordinator(peer: NodeId, msg: CoordinatorMsg, timeoutMs: number): Promise<CoordinatorReply> {
    return this.post(peer, '/internal/coordinator', msg, timeoutMs);
  }

  replicate(peer: NodeId, msg: ReplicateMsg, timeoutMs: number): Promise<ReplicateReply> {
    return this.post(peer, msg.entries.length === 0 ? '/internal/heartbeat' : '/internal/replicate', msg, timeoutMs);
  }

  async readLog(peer: NodeId, fromLsn: number, timeoutMs: number): Promise<LogReadReply> {
    const url = this.url(peer, `/internal/log?from=${fromLsn}&limit=1000`);
    const res = await this.http.request<LogReadReply>({ method: 'GET', url, timeoutMs });
    if (res.status !== 200) throw new PeerHttpError(res.status, url);
    return res.body;
  }
}
