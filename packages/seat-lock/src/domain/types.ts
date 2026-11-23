/** Tipos del dominio seat-lock (ADR-0003). Sin dependencias de red ni de base de datos. */

export type NodeId = number;

export type Role = 'FOLLOWER' | 'CANDIDATE' | 'LEADER' | 'READ_ONLY';

export type SeatStatus = 'AVAILABLE' | 'LOCKED' | 'SOLD';

export type TxState = 'LOCKED' | 'SOLD' | 'RELEASED' | 'EXPIRED' | 'COMPENSATED';

export interface SeatSeed {
  seatId: string;
  seatNumber: string;
  zone: string;
}

/**
 * Comandos del log replicado. Son **deterministas**: todo valor dependiente del reloj
 * (p. ej. `expiresAt`) lo fija el líder al proponer la entrada, nunca el seguidor al aplicarla.
 */
export type Command =
  | { op: 'NOOP' }
  | { op: 'CREATE_EVENT'; eventId: string; name: string; seats: SeatSeed[] }
  | { op: 'LOCK'; txId: string; eventId: string; seatIds: string[]; expiresAt: number }
  | { op: 'RENEW'; txId: string; expiresAt: number }
  | { op: 'CONFIRM'; txId: string }
  | { op: 'RELEASE'; txId: string; reason: string }
  | { op: 'EXPIRE'; txId: string }
  | { op: 'COMPENSATE'; txId: string; reason: string };

export type Op = Command['op'];

export interface LogEntry {
  lsn: number;
  term: number;
  cmd: Command;
}

/**
 * Fencing token = (term << 32) | lsn de la entrada LOCK. Estrictamente creciente entre
 * términos y único aunque una LSN no confirmada se reasigne tras una elección (ADR-0003 §4).
 * Se serializa como string porque excede Number.MAX_SAFE_INTEGER.
 */
export function fencingToken(term: number, lsn: number): string {
  return ((BigInt(term) << 32n) | BigInt(lsn)).toString();
}

export function compareTokens(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// ── Mensajes entre réplicas ─────────────────────────────────────────────────

export interface ElectionMsg {
  candidateId: NodeId;
  term: number;
}

export interface ElectionReply {
  answer: 'OK';
  fromId: NodeId;
  term: number;
}

export interface CoordinatorMsg {
  leaderId: NodeId;
  term: number;
}

export interface CoordinatorReply {
  ack: boolean;
  reason?: 'STALE_TERM' | 'HIGHER_ID_ALIVE';
  fromId: NodeId;
  term: number;
  lastTerm: number;
  lastLsn: number;
}

/** AppendEntries: con `entries` vacío hace de heartbeat. */
export interface ReplicateMsg {
  leaderId: NodeId;
  term: number;
  prevLsn: number;
  prevTerm: number;
  entries: LogEntry[];
  commitLsn: number;
}

export interface ReplicateReply {
  ack: boolean;
  reason?: 'STALE_TERM' | 'LOG_MISMATCH';
  term: number;
  lastLsn: number;
}

export interface LogReadReply {
  entries: LogEntry[];
  lastLsn: number;
  lastTerm: number;
}
