import type {
  CoordinatorMsg,
  CoordinatorReply,
  ElectionMsg,
  ElectionReply,
  LogEntry,
  LogReadReply,
  NodeId,
  ReplicateMsg,
  ReplicateReply,
} from './types.js';

/** Estado durable del nodo: term y voto (Raft-style) + índice de commit. */
export interface NodeMeta {
  term: number;
  votedFor: NodeId | null;
  commitLsn: number;
}

/** Almacenamiento durable del log. El nodo serializa las escrituras; la implementación no necesita locks. */
export interface LogStore {
  load(): Promise<{ meta: NodeMeta; entries: LogEntry[] }>;
  saveVote(term: number, votedFor: NodeId | null): Promise<void>;
  append(entries: LogEntry[]): Promise<void>;
  /** Borra las entradas con lsn ≥ `fromLsn` (nunca por debajo del commit). */
  truncateFrom(fromLsn: number): Promise<void>;
  /** Monotónico: un valor menor que el persistido se ignora. */
  saveCommitLsn(lsn: number): Promise<void>;
}

/** RPC entre réplicas. Un fallo de transporte (peer caído/partición/timeout) se modela como excepción. */
export interface PeerTransport {
  election(peer: NodeId, msg: ElectionMsg, timeoutMs: number): Promise<ElectionReply>;
  coordinator(peer: NodeId, msg: CoordinatorMsg, timeoutMs: number): Promise<CoordinatorReply>;
  replicate(peer: NodeId, msg: ReplicateMsg, timeoutMs: number): Promise<ReplicateReply>;
  readLog(peer: NodeId, fromLsn: number, timeoutMs: number): Promise<LogReadReply>;
}

export class MemoryLogStore implements LogStore {
  meta: NodeMeta = { term: 0, votedFor: null, commitLsn: 0 };
  entries: LogEntry[] = [];

  async load(): Promise<{ meta: NodeMeta; entries: LogEntry[] }> {
    return { meta: { ...this.meta }, entries: this.entries.map((e) => structuredClone(e)) };
  }

  async saveVote(term: number, votedFor: NodeId | null): Promise<void> {
    this.meta = { ...this.meta, term, votedFor };
  }

  async append(entries: LogEntry[]): Promise<void> {
    for (const e of entries) {
      if (e.lsn !== this.entries.length + 1) throw new Error(`store gap: ${e.lsn} after ${this.entries.length}`);
      this.entries.push(structuredClone(e));
    }
  }

  async truncateFrom(fromLsn: number): Promise<void> {
    this.entries = this.entries.filter((e) => e.lsn < fromLsn);
  }

  async saveCommitLsn(lsn: number): Promise<void> {
    this.meta = { ...this.meta, commitLsn: Math.max(this.meta.commitLsn, lsn) };
  }
}
