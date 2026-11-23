import { randomBytes } from 'node:crypto';

/**
 * Propagación W3C Trace Context (`traceparent`). Cada salto conserva el `traceId`
 * y crea un `spanId` propio cuyo padre es el span del llamador.
 */
export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  sampled: boolean;
}

export type HexGen = (bytes: number) => string;

export const randomHex: HexGen = (bytes) => randomBytes(bytes).toString('hex');

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);

export interface ParsedTraceparent {
  traceId: string;
  parentId: string;
  sampled: boolean;
}

export function parseTraceparent(header: string | undefined): ParsedTraceparent | null {
  if (!header) return null;
  const m = TRACEPARENT_RE.exec(header.trim().toLowerCase());
  if (!m) return null;
  const [, version, traceId, parentId, flags] = m;
  if (!version || !traceId || !parentId || !flags) return null;
  if (version === 'ff' || traceId === ZERO_TRACE || parentId === ZERO_SPAN) return null;
  return { traceId, parentId, sampled: (parseInt(flags, 16) & 1) === 1 };
}

/** Continúa la traza entrante o abre una nueva si el header falta o es inválido. */
export function continueTrace(incoming: string | undefined, hex: HexGen = randomHex): TraceContext {
  const parsed = parseTraceparent(incoming);
  if (parsed) {
    return { traceId: parsed.traceId, spanId: hex(8), parentSpanId: parsed.parentId, sampled: parsed.sampled };
  }
  return { traceId: hex(16), spanId: hex(8), parentSpanId: null, sampled: true };
}

export function formatTraceparent(traceId: string, spanId: string, sampled: boolean): string {
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
}
