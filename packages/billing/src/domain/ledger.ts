import { canonicalJson } from '@skylock/shared';
import { createHash } from 'node:crypto';

export type Role = 'PRIMARY' | 'PASSIVE';

export type AuthStatus = 'HELD' | 'CAPTURED' | 'VOIDED' | 'REFUNDED' | 'EXPIRED';

/**
 * Operaciones del WAL. Deterministas: ids y tiempos los fija el primario al proponerlas,
 * así primario y pasivo llegan exactamente al mismo ledger aplicando el mismo prefijo.
 */
export type WalOp =
  | { op: 'AUTHORIZE'; authId: string; txId: string; amountCents: number; createdAt: number; expiresAt: number }
  | { op: 'CAPTURE'; authId: string; transactionId: string; receiptId: string; issuedAt: number }
  | { op: 'VOID'; authId: string; reason: string }
  | { op: 'REFUND'; authId: string; reason: string }
  | { op: 'EXPIRE'; authId: string };

export interface WalEntry {
  lsn: number;
  /** Epoch del primario que escribió la entrada (fencing). */
  epoch: number;
  op: WalOp;
}

export interface Authorization {
  authId: string;
  txId: string;
  amountCents: number;
  status: AuthStatus;
  /** fencing_token = epoch del primario que creó el hold (RF-BILL-03). */
  epoch: number;
  createdAt: number;
  expiresAt: number;
  transactionId: string | null;
  receiptId: string | null;
  lastLsn: number;
}

export interface LedgerTransaction {
  transactionId: string;
  authId: string;
  txId: string;
  amountCents: number;
  status: 'CAPTURED' | 'REFUNDED';
  receiptNo: string;
  createdAt: number;
}

export interface ReceiptPayload {
  txId: string;
  authId: string;
  amountCents: number;
  epoch: number;
  issuedAt: number;
  receiptNo: string;
}

export interface Receipt {
  receiptId: string;
  transactionId: string;
  payload: ReceiptPayload;
  hash: string;
  issuedAt: number;
}

export type LedgerEffect =
  | { kind: 'authorized' | 'captured' | 'voided' | 'refunded' | 'expired'; auth: Authorization }
  | { kind: 'anomaly'; detail: string };

export const receiptHash = (p: ReceiptPayload): string => createHash('sha256').update(canonicalJson(p)).digest('hex');

/** Número de recibo determinista y legible (RF-BILL-06). */
export const receiptNumber = (txId: string, authId: string): string =>
  createHash('sha256').update(`${txId}|${authId}`).digest('hex').slice(0, 12).toUpperCase();

export class Ledger {
  readonly auths = new Map<string, Authorization>();
  readonly byTx = new Map<string, string>();
  readonly transactions = new Map<string, LedgerTransaction>();
  readonly receipts = new Map<string, Receipt>();
  appliedLsn = 0;
  /** Hash encadenado de las entradas aplicadas (ver `fingerprint`). */
  chain = '';

  apply(entry: WalEntry): LedgerEffect {
    if (entry.lsn !== this.appliedLsn + 1) throw new Error(`apply out of order: ${entry.lsn} after ${this.appliedLsn}`);
    this.appliedLsn = entry.lsn;
    this.chain = createHash('sha256').update(this.chain).update(canonicalJson(entry)).digest('hex');
    const op = entry.op;
    if (op.op === 'AUTHORIZE') {
      if (this.byTx.has(op.txId) || this.auths.has(op.authId))
        return { kind: 'anomaly', detail: `duplicate authorize ${op.txId}` };
      const auth: Authorization = {
        authId: op.authId,
        txId: op.txId,
        amountCents: op.amountCents,
        status: 'HELD',
        epoch: entry.epoch,
        createdAt: op.createdAt,
        expiresAt: op.expiresAt,
        transactionId: null,
        receiptId: null,
        lastLsn: entry.lsn,
      };
      this.auths.set(auth.authId, auth);
      this.byTx.set(auth.txId, auth.authId);
      return { kind: 'authorized', auth: { ...auth } };
    }
    const auth = this.auths.get(op.authId);
    if (!auth) return { kind: 'anomaly', detail: `${op.op} on unknown auth ${op.authId}` };
    auth.lastLsn = entry.lsn;
    switch (op.op) {
      case 'CAPTURE': {
        if (auth.status !== 'HELD') return { kind: 'anomaly', detail: `CAPTURE on ${auth.status}` };
        const receiptNo = receiptNumber(auth.txId, auth.authId);
        const payload: ReceiptPayload = {
          txId: auth.txId,
          authId: auth.authId,
          amountCents: auth.amountCents,
          epoch: auth.epoch,
          issuedAt: op.issuedAt,
          receiptNo,
        };
        this.transactions.set(op.transactionId, {
          transactionId: op.transactionId,
          authId: auth.authId,
          txId: auth.txId,
          amountCents: auth.amountCents,
          status: 'CAPTURED',
          receiptNo,
          createdAt: op.issuedAt,
        });
        this.receipts.set(op.receiptId, {
          receiptId: op.receiptId,
          transactionId: op.transactionId,
          payload,
          hash: receiptHash(payload),
          issuedAt: op.issuedAt,
        });
        auth.status = 'CAPTURED';
        auth.transactionId = op.transactionId;
        auth.receiptId = op.receiptId;
        return { kind: 'captured', auth: { ...auth } };
      }
      case 'VOID':
      case 'EXPIRE':
        if (auth.status !== 'HELD') return { kind: 'anomaly', detail: `${op.op} on ${auth.status}` };
        auth.status = op.op === 'VOID' ? 'VOIDED' : 'EXPIRED';
        return { kind: op.op === 'VOID' ? 'voided' : 'expired', auth: { ...auth } };
      case 'REFUND': {
        if (auth.status !== 'CAPTURED' || !auth.transactionId)
          return { kind: 'anomaly', detail: `REFUND on ${auth.status}` };
        auth.status = 'REFUNDED';
        const t = this.transactions.get(auth.transactionId);
        if (t) t.status = 'REFUNDED';
        return { kind: 'refunded', auth: { ...auth } };
      }
    }
  }

  byTxId(txId: string): Authorization | undefined {
    const id = this.byTx.get(txId);
    return id ? this.auths.get(id) : undefined;
  }

  /**
   * Invariante 3: Σ capturado == Σ transacciones == Σ recibos (de transacciones vigentes) y
   * ningún txId con más de un cobro (defensa en profundidad contra doble cobro).
   */
  audit(): {
    capturedCents: number;
    transactionsCents: number;
    receiptsCents: number;
    duplicateTxIds: number;
    capturedTxIds: string[];
  } {
    const captured = [...this.auths.values()].filter((a) => a.status === 'CAPTURED');
    const liveTx = [...this.transactions.values()].filter((t) => t.status === 'CAPTURED');
    const liveIds = new Set(liveTx.map((t) => t.transactionId));
    const receipts = [...this.receipts.values()].filter((r) => liveIds.has(r.transactionId));
    const perTx = new Map<string, number>();
    for (const t of this.transactions.values()) perTx.set(t.txId, (perTx.get(t.txId) ?? 0) + 1);
    return {
      capturedCents: captured.reduce((s, a) => s + a.amountCents, 0),
      transactionsCents: liveTx.reduce((s, t) => s + t.amountCents, 0),
      receiptsCents: receipts.reduce((s, r) => s + r.payload.amountCents, 0),
      duplicateTxIds: [...perTx.values()].filter((n) => n > 1).length,
      capturedTxIds: captured.map((a) => a.txId).sort(),
    };
  }

  /** Huella del ledger: dos réplicas con el mismo contenido producen el mismo hash. */
  /**
   * Huella O(1): hash encadenado de las entradas aplicadas. El ledger es función determinista del
   * prefijo de WAL aplicado, así que dos réplicas con la misma huella tienen el mismo ledger.
   * (Hallazgo F5: recalcular un hash de TODO el ledger en cada /v1/replication/state saturaba el
   * event loop de billing con ~15 000 autorizaciones y hacía expirar lecturas triviales.)
   */
  fingerprint(): string {
    return `${this.appliedLsn}:${this.chain.slice(0, 16)}`;
  }
}
