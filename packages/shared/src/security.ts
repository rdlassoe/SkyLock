import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HEADER } from './context.js';
import { ProblemError } from './problem.js';

/** Comparación en tiempo constante (se hashea primero para igualar longitudes). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

type Headers = Record<string, string | string[] | undefined>;

function headerValue(headers: Headers, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export function requireToken(headers: Headers, header: string, expected: string): void {
  const got = headerValue(headers, header);
  if (got === undefined || !safeEqual(got, expected)) {
    throw new ProblemError({ status: 401, code: 'UNAUTHORIZED', detail: `Missing or invalid ${header}` });
  }
}

export const requireChaosToken = (headers: Headers, expected: string): void =>
  requireToken(headers, HEADER.chaosToken, expected);

export const requireAdminToken = (headers: Headers, expected: string): void =>
  requireToken(headers, HEADER.adminToken, expected);

// ── JWT HS256 mínimo (§2: sin OAuth; el edge valida y propaga X-User-Id) ─────────

const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export function signJwt(
  claims: Record<string, unknown>,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
  ttlSec = 3600,
): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: nowSec, exp: nowSec + ttlSec, ...claims }));
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

/** Verifica firma HS256 y expiración; cualquier fallo ⇒ 401 (sin detalles que ayuden a un atacante). */
export function verifyJwt(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Record<string, unknown> {
  const fail = (why: string): never => {
    throw new ProblemError({ status: 401, code: 'UNAUTHORIZED', detail: `Invalid token (${why})` });
  };
  const parts = token.split('.');
  if (parts.length !== 3) return fail('format');
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string };
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return fail('encoding');
  }
  if (header.alg !== 'HS256') return fail('alg');
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  if (!safeEqual(expected, sig)) return fail('signature');
  if (typeof claims.exp === 'number' && claims.exp < nowSec) return fail('expired');
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) return fail('sub');
  return claims;
}
