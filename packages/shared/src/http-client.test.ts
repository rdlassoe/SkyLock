import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from './clock.js';
import { createCaresLookup, HttpClient, HttpTimeoutError } from './http-client.js';
import { isRetryableError } from './retry.js';

let silent: TcpServer;
let silentPort = 0;
const sockets: Socket[] = [];
let ok: Server;
let okPort = 0;

beforeAll(async () => {
  // Acepta la conexión TCP pero jamás responde: simula un peer colgado.
  silent = createTcpServer((s) => sockets.push(s));
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  silentPort = (silent.address() as AddressInfo).port;
  ok = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => ok.listen(0, '127.0.0.1', r));
  okPort = (ok.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => silent.close(() => r()));
  await new Promise<void>((r) => ok.close(() => r()));
});

describe('HttpClient: nunca espera más que su timeout (§5.5)', () => {
  it('peer que acepta y no responde ⇒ rechaza en ~timeout con error reintentable', async () => {
    const http = new HttpClient(systemClock, 5000);
    const t0 = performance.now();
    const err = await http
      .request({ method: 'GET', url: `http://127.0.0.1:${silentPort}/x`, timeoutMs: 200 })
      .catch((e: unknown) => e);
    const ms = performance.now() - t0;
    expect(err).toBeInstanceOf(HttpTimeoutError);
    expect(isRetryableError(err)).toBe(true);
    expect(ms).toBeLessThan(700);
    await http.close();
  });

  it('IP no enrutable (connect que no termina) ⇒ rechaza en ~timeout, no en los 10 s por defecto de undici', async () => {
    const http = new HttpClient(systemClock, 5000);
    const t0 = performance.now();
    await expect(
      http.request({ method: 'GET', url: 'http://10.255.255.1:7400/health/ready', timeoutMs: 300 }),
    ).rejects.toBeDefined();
    expect(performance.now() - t0).toBeLessThan(1200);
    await http.close();
  });

  it('respuesta normal: JSON parseado', async () => {
    const http = new HttpClient(systemClock, 1000);
    const r = await http.request<{ ok: boolean }>({ method: 'GET', url: `http://127.0.0.1:${okPort}/` });
    expect(r).toMatchObject({ status: 200, body: { ok: true } });
    await http.close();
  });
});

describe('createCaresLookup (DNS no bloqueante, hallazgo F7)', () => {
  const lookup = createCaresLookup(300);
  const call = (host: string, opts: object) =>
    new Promise<unknown[]>((resolve) => {
      (lookup as unknown as (h: string, o: object, cb: (...a: unknown[]) => void) => void)(host, opts, (...a) =>
        resolve(a),
      );
    });

  it('devuelve IPs literales sin consultar DNS', async () => {
    expect(await call('10.1.2.3', {})).toEqual([null, '10.1.2.3', 4]);
  });

  it('resuelve localhost sin DNS', async () => {
    expect(await call('localhost', {})).toEqual([null, '127.0.0.1', 4]);
  });

  it('con all:true (autoSelectFamily de Node ≥ 20) responde un array', async () => {
    expect(await call('127.0.0.1', { all: true })).toEqual([null, [{ address: '127.0.0.1', family: 4 }]]);
  });

  it('un nombre inexistente falla acotado (no cuelga)', async () => {
    const t = Date.now();
    const [err] = await call('no-existe.invalid', {});
    expect(err).toBeTruthy();
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it('HttpClient sigue funcionando con el lookup c-ares (localhost)', async () => {
    const http = new HttpClient(systemClock, 2000);
    const r = await http.request<{ ok: boolean }>({ method: 'GET', url: `http://localhost:${okPort}/` });
    expect(r.status).toBe(200);
    await http.close();
  });
});

describe('createCaresLookup: consultas concurrentes', () => {
  it('varias resoluciones simultáneas del mismo nombre reciben todas respuesta', async () => {
    const lookup = createCaresLookup(300) as unknown as (h: string, o: object, cb: (...a: unknown[]) => void) => void;
    const results = await Promise.all(
      Array.from(
        { length: 5 },
        () => new Promise<unknown[]>((resolve) => lookup('no-existe.invalid', {}, (...a) => resolve(a))),
      ),
    );
    expect(results).toHaveLength(5);
    for (const [err] of results) expect(err).toBeTruthy();
  });
});
