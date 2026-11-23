import { fencingToken, type LogEntry, type SeatSeed, type SeatStatus, type TxState } from './types.js';

export interface Seat extends SeatSeed {
  eventId: string;
  status: SeatStatus;
  txId: string | null;
}

export interface Tx {
  txId: string;
  eventId: string;
  seatIds: string[];
  state: TxState;
  fencingToken: string;
  expiresAt: number;
  /** LSN de la entrada LOCK (origen del token). */
  lockLsn: number;
  /** Última LSN que modificó la transacción (para respuestas idempotentes). */
  lastLsn: number;
}

export interface EventInfo {
  eventId: string;
  name: string;
  seatIds: string[];
}

/** Efecto observable de aplicar una entrada (alimenta eventos SSE en el líder). */
export type ApplyEffect =
  | { kind: 'none' }
  | { kind: 'event_created'; eventId: string; seats: number }
  | { kind: 'lock_acquired' | 'lock_renewed' | 'seat_sold' | 'lock_released' | 'lock_expired' | 'compensated'; tx: Tx }
  | { kind: 'anomaly'; detail: string };

/**
 * Máquina de estados replicada. `apply` es determinista y solo depende de la entrada:
 * todas las réplicas que aplican el mismo prefijo de log llegan al mismo estado.
 * Es aquí —y solo aquí— donde un asiento cambia de dueño (§13.2: el mutex no es un
 * `UPDATE ... WHERE` de Postgres).
 */
export class SeatState {
  readonly seats = new Map<string, Seat>();
  readonly txs = new Map<string, Tx>();
  readonly events = new Map<string, EventInfo>();
  appliedLsn = 0;

  apply(entry: LogEntry): ApplyEffect {
    if (entry.lsn !== this.appliedLsn + 1) {
      throw new Error(`apply out of order: expected lsn ${this.appliedLsn + 1}, got ${entry.lsn}`);
    }
    this.appliedLsn = entry.lsn;
    const cmd = entry.cmd;
    switch (cmd.op) {
      case 'NOOP':
        return { kind: 'none' };
      case 'CREATE_EVENT': {
        if (this.events.has(cmd.eventId)) return { kind: 'anomaly', detail: `event ${cmd.eventId} exists` };
        for (const s of cmd.seats) {
          this.seats.set(s.seatId, { ...s, eventId: cmd.eventId, status: 'AVAILABLE', txId: null });
        }
        this.events.set(cmd.eventId, { eventId: cmd.eventId, name: cmd.name, seatIds: cmd.seats.map((s) => s.seatId) });
        return { kind: 'event_created', eventId: cmd.eventId, seats: cmd.seats.length };
      }
      case 'LOCK': {
        if (this.txs.has(cmd.txId)) return { kind: 'anomaly', detail: `tx ${cmd.txId} already exists` };
        const busy = cmd.seatIds.filter((id) => this.seats.get(id)?.status !== 'AVAILABLE');
        if (busy.length > 0) return { kind: 'anomaly', detail: `LOCK on non-available seats ${busy.join(',')}` };
        const tx: Tx = {
          txId: cmd.txId,
          eventId: cmd.eventId,
          seatIds: [...cmd.seatIds],
          state: 'LOCKED',
          fencingToken: fencingToken(entry.term, entry.lsn),
          expiresAt: cmd.expiresAt,
          lockLsn: entry.lsn,
          lastLsn: entry.lsn,
        };
        this.txs.set(tx.txId, tx);
        for (const id of tx.seatIds) this.setSeat(id, 'LOCKED', tx.txId);
        return { kind: 'lock_acquired', tx: { ...tx } };
      }
      case 'RENEW': {
        const tx = this.txs.get(cmd.txId);
        if (!tx || tx.state !== 'LOCKED') return { kind: 'anomaly', detail: `RENEW on ${cmd.txId} not LOCKED` };
        tx.expiresAt = cmd.expiresAt;
        tx.lastLsn = entry.lsn;
        return { kind: 'lock_renewed', tx: { ...tx } };
      }
      case 'CONFIRM': {
        const tx = this.txs.get(cmd.txId);
        if (!tx || tx.state !== 'LOCKED') return { kind: 'anomaly', detail: `CONFIRM on ${cmd.txId} not LOCKED` };
        tx.state = 'SOLD';
        tx.lastLsn = entry.lsn;
        for (const id of tx.seatIds) this.setSeat(id, 'SOLD', tx.txId);
        return { kind: 'seat_sold', tx: { ...tx } };
      }
      case 'RELEASE':
      case 'EXPIRE': {
        const tx = this.txs.get(cmd.txId);
        if (!tx || tx.state !== 'LOCKED') return { kind: 'anomaly', detail: `${cmd.op} on ${cmd.txId} not LOCKED` };
        tx.state = cmd.op === 'RELEASE' ? 'RELEASED' : 'EXPIRED';
        tx.lastLsn = entry.lsn;
        for (const id of tx.seatIds) this.setSeat(id, 'AVAILABLE', null);
        return { kind: cmd.op === 'RELEASE' ? 'lock_released' : 'lock_expired', tx: { ...tx } };
      }
      case 'COMPENSATE': {
        const tx = this.txs.get(cmd.txId);
        if (!tx || (tx.state !== 'SOLD' && tx.state !== 'LOCKED')) {
          return { kind: 'anomaly', detail: `COMPENSATE on ${cmd.txId} in ${tx?.state ?? 'missing'}` };
        }
        tx.state = 'COMPENSATED';
        tx.lastLsn = entry.lsn;
        for (const id of tx.seatIds) this.setSeat(id, 'AVAILABLE', null);
        return { kind: 'compensated', tx: { ...tx } };
      }
    }
  }

  private setSeat(seatId: string, status: SeatStatus, txId: string | null): void {
    const seat = this.seats.get(seatId);
    if (seat) {
      seat.status = status;
      seat.txId = txId;
    }
  }

  clone(): SeatState {
    const c = new SeatState();
    for (const [k, v] of this.seats) c.seats.set(k, { ...v });
    for (const [k, v] of this.txs) c.txs.set(k, { ...v, seatIds: [...v.seatIds] });
    for (const [k, v] of this.events) c.events.set(k, { ...v, seatIds: [...v.seatIds] });
    c.appliedLsn = this.appliedLsn;
    return c;
  }
}

export interface InvariantReport {
  violations: string[];
  events: { eventId: string; capacity: number; sold: number; locked: number; soldTokens: Record<string, string> }[];
}

/**
 * RF-SEAT-09 / invariantes globales 1, 2 y 5:
 *  - vendidos ≤ capacidad por evento;
 *  - ningún asiento con más de una transacción activa;
 *  - estado del asiento coherente con el de su transacción.
 */
export function checkInvariants(state: SeatState): InvariantReport {
  const violations: string[] = [];
  const owners = new Map<string, string[]>();
  for (const tx of state.txs.values()) {
    if (tx.state !== 'LOCKED' && tx.state !== 'SOLD') continue;
    for (const id of tx.seatIds) owners.set(id, [...(owners.get(id) ?? []), tx.txId]);
  }
  for (const [seatId, txIds] of owners) {
    if (txIds.length > 1) violations.push(`seat ${seatId} owned by ${txIds.length} active txs`);
  }
  for (const seat of state.seats.values()) {
    const owner = seat.txId ? state.txs.get(seat.txId) : undefined;
    if (seat.status === 'AVAILABLE' && seat.txId !== null) violations.push(`seat ${seat.seatId} AVAILABLE with tx`);
    if (seat.status !== 'AVAILABLE') {
      const expected = seat.status === 'LOCKED' ? 'LOCKED' : 'SOLD';
      if (!owner || owner.state !== expected || !owner.seatIds.includes(seat.seatId)) {
        violations.push(
          `seat ${seat.seatId} ${seat.status} but tx ${seat.txId ?? 'none'} is ${owner?.state ?? 'missing'}`,
        );
      }
    }
  }
  const events = [...state.events.values()].map((e) => {
    let sold = 0;
    let locked = 0;
    const soldTokens: Record<string, string> = {};
    for (const id of e.seatIds) {
      const seat = state.seats.get(id);
      if (seat?.status === 'SOLD') {
        sold++;
        const tx = seat.txId ? state.txs.get(seat.txId) : undefined;
        if (tx) soldTokens[id] = tx.fencingToken;
      } else if (seat?.status === 'LOCKED') locked++;
    }
    if (sold > e.seatIds.length) violations.push(`event ${e.eventId} oversold ${sold}/${e.seatIds.length}`);
    return { eventId: e.eventId, capacity: e.seatIds.length, sold, locked, soldTokens };
  });
  return { violations, events };
}
