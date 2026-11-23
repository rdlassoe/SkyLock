import { ProblemError, parseOrThrow, requireAdminToken, type ServiceKit } from '@skylock/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { SeatLockConfig } from './config.js';
import { NotLeaderError, type SeatLockNode, type TxView, type WriteRequest, type WriteResult } from './domain/node.js';
import type { LogEntry, SeatSeed } from './domain/types.js';
import type { SeatLockMetrics } from './metrics.js';

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'identificador inválido');
const token = z.string().regex(/^[0-9]{1,20}$/, 'fencingToken debe ser un entero decimal');

const lockBody = z.object({
  eventId: id,
  seatIds: z
    .array(id)
    .min(1)
    .max(10)
    .refine((a) => new Set(a).size === a.length, 'seatIds repetidos'),
  txId: id,
  ttlMs: z.number().int().min(1000).max(60_000).optional(),
});
const tokenBody = z.object({ fencingToken: token });
const renewBody = tokenBody.extend({ ttlMs: z.number().int().min(1000).max(60_000).optional() });
const releaseBody = z.object({
  fencingToken: token.nullable().default(null),
  reason: z.string().max(200).default('abort'),
});
const compensateBody = tokenBody.extend({ reason: z.string().min(1).max(200) });
/** Asientos máximos por evento (una entrada del log replicado). */
const MAX_EVENT_SEATS = 5000;
const eventBody = z.object({
  eventId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().min(1).max(200),
  zones: z
    .array(
      z.object({
        zone: z.string().regex(/^[A-Za-z0-9_-]{1,16}$/),
        rows: z.number().int().min(1).max(100),
        seatsPerRow: z.number().int().min(1).max(26),
      }),
    )
    .min(1)
    .refine((zs) => new Set(zs.map((z) => z.zone)).size === zs.length, 'zonas repetidas')
    // Acota el tamaño de UNA entrada del log replicado (≈ 80 B por asiento ⇒ ≤ 400 KB). R-20.
    .refine(
      (zs) => zs.reduce((n, z) => n + z.rows * z.seatsPerRow, 0) <= MAX_EVENT_SEATS,
      `máximo ${MAX_EVENT_SEATS} asientos por evento`,
    ),
});
const txParams = z.object({ txId: id });
const eventParams = z.object({ eventId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const nodeId = z.number().int().min(1).max(99);
const electionBody = z.object({ candidateId: nodeId, term: z.number().int().min(0) });
const coordinatorBody = z.object({ leaderId: nodeId, term: z.number().int().min(1) });
const entrySchema = z.object({
  lsn: z.number().int().positive(),
  term: z.number().int().positive(),
  cmd: z.object({ op: z.string() }).passthrough(),
});
const replicateBody = z.object({
  leaderId: nodeId,
  term: z.number().int().min(1),
  prevLsn: z.number().int().min(0),
  prevTerm: z.number().int().min(0),
  commitLsn: z.number().int().min(0),
  entries: z.array(entrySchema).max(5000),
});
const logQuery = z.object({
  from: z.coerce.number().int().min(1),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

/** Asientos del seed: filas numeradas de forma continua entre zonas, letras A..Z por fila ("14C"). */
export function expandSeats(eventId: string, zones: z.infer<typeof eventBody>['zones']): SeatSeed[] {
  const out: SeatSeed[] = [];
  let row = 0;
  for (const z of zones) {
    for (let r = 0; r < z.rows; r++) {
      row++;
      for (let k = 0; k < z.seatsPerRow; k++) {
        const seatNumber = `${row}${String.fromCharCode(65 + k)}`;
        out.push({ seatId: `${eventId}:${z.zone}:${seatNumber}`, seatNumber, zone: z.zone });
      }
    }
  }
  return out;
}

function txBody(tx: TxView) {
  return {
    txId: tx.txId,
    state: tx.state,
    fencingToken: tx.fencingToken,
    seatIds: tx.seatIds,
    expiresAt: tx.expiresAt,
  };
}

export function registerSeatLockRoutes(
  kit: ServiceKit,
  config: SeatLockConfig,
  node: SeatLockNode,
  metrics: SeatLockMetrics,
): void {
  const { app } = kit;

  /**
   * Ejecuta una escritura en el líder. En un seguidor responde 307 con `Location` del líder
   * (RF-SEAT-08) o, con REDIRECT_MODE=forward, reenvía la petición de forma transparente.
   */
  const onLeader = async (
    request: FastifyRequest,
    reply: FastifyReply,
    run: () => Promise<WriteResult>,
    send: (r: WriteResult) => FastifyReply,
  ): Promise<FastifyReply> => {
    try {
      return send(await run());
    } catch (err) {
      if (!(err instanceof NotLeaderError)) throw err;
      const base = config.CLUSTER_URLS[String(err.leaderId)];
      if (!base) throw new ProblemError({ status: 503, code: 'NOT_LEADER', retryable: true, retryAfterMs: 300 });
      const location = `${base}${request.url}`;
      void reply.header('x-leader-id', String(err.leaderId));
      if (config.REDIRECT_MODE === 'redirect') return reply.status(307).header('location', location).send();
      const res = await kit.http.request({
        method: request.method as 'POST' | 'DELETE' | 'GET',
        url: location,
        ctx: request.ctx,
        ...(request.body !== undefined ? { body: request.body } : {}),
      });
      return reply.status(res.status).send(res.body);
    }
  };

  const submit = (req: WriteRequest) => () => node.submit(req);
  const sendTx = (reply: FastifyReply, status: number) => (r: WriteResult) => {
    if (r.kind !== 'tx')
      throw new ProblemError({ status: 500, code: 'INTERNAL', detail: `unexpected result ${r.kind}` });
    return reply.status(status).send({ ...txBody(r.tx), leaderId: r.leaderId, term: r.term });
  };

  // ── API pública ────────────────────────────────────────────────────────────

  app.post('/v1/locks', async (request, reply) => {
    const body = parseOrThrow(lockBody, request.body);
    try {
      const out = await onLeader(request, reply, submit({ kind: 'lock', ...body }), sendTx(reply, 201));
      metrics.lockOutcomes.inc({ outcome: String(reply.statusCode) });
      return out;
    } catch (err) {
      metrics.lockOutcomes.inc({ outcome: err instanceof ProblemError ? err.code : 'error' });
      throw err;
    }
  });

  app.post('/v1/locks/:txId/renew', async (request, reply) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    const body = parseOrThrow(renewBody, request.body);
    return onLeader(request, reply, submit({ kind: 'renew', txId, ...body }), sendTx(reply, 200));
  });

  app.post('/v1/locks/:txId/confirm', async (request, reply) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    const body = parseOrThrow(tokenBody, request.body);
    return onLeader(
      request,
      reply,
      submit({ kind: 'confirm', txId, fencingToken: body.fencingToken }),
      sendTx(reply, 200),
    );
  });

  app.post('/v1/locks/:txId/compensate', async (request, reply) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    const body = parseOrThrow(compensateBody, request.body);
    return onLeader(request, reply, submit({ kind: 'compensate', txId, ...body }), sendTx(reply, 200));
  });

  app.delete('/v1/locks/:txId', async (request, reply) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    const body = parseOrThrow(releaseBody, request.body ?? {});
    return onLeader(request, reply, submit({ kind: 'release', txId, ...body }), sendTx(reply, 200));
  });

  app.post('/v1/events', async (request, reply) => {
    requireAdminToken(request.headers, config.ADMIN_TOKEN);
    const body = parseOrThrow(eventBody, request.body);
    const seats = expandSeats(body.eventId, body.zones);
    return onLeader(
      request,
      reply,
      submit({ kind: 'create_event', eventId: body.eventId, name: body.name, seats }),
      (r) => reply.status(201).send(r),
    );
  });

  /** Lectura local en cualquier réplica: consistencia eventual acotada (X-Applied-Lsn). */
  app.get('/v1/events/:eventId/seats', async (request, reply) => {
    const { eventId } = parseOrThrow(eventParams, request.params, 'path');
    const state = node.committed;
    const event = state.events.get(eventId);
    if (!event) throw new ProblemError({ status: 404, code: 'NOT_FOUND', detail: `Event ${eventId} not found` });
    void reply.header('x-applied-lsn', String(state.appliedLsn));
    void reply.header('x-replica-lag-ms', String(node.role === 'LEADER' ? 0 : (node.msSinceHeartbeat() ?? -1)));
    return {
      eventId,
      name: event.name,
      capacity: event.seatIds.length,
      appliedLsn: state.appliedLsn,
      servedBy: config.NODE_ID,
      seats: event.seatIds.map((seatId) => {
        const s = state.seats.get(seatId);
        const tx = s?.txId ? state.txs.get(s.txId) : undefined;
        return {
          seatId,
          seatNumber: s?.seatNumber ?? seatId,
          zone: s?.zone ?? '',
          status: s?.status ?? 'AVAILABLE',
          txId: s?.txId ?? null,
          expiresAt: tx && tx.state === 'LOCKED' ? tx.expiresAt : null,
        };
      }),
    };
  });

  app.get('/v1/cluster/state', async () => ({
    nodeId: Number(config.NODE_ID),
    role: node.role,
    leaderId: node.leaderId,
    term: node.term,
    logLsn: node.lastLsn(),
    commitLsn: node.commitLsn,
    lastHeartbeatMs: node.msSinceHeartbeat(),
    peers: node.peerSnapshot().map((p) => ({ ...p, url: config.CLUSTER_URLS[String(p.nodeId)] ?? null })),
  }));

  app.get('/v1/audit/invariants', async () => {
    const r = node.invariants();
    return {
      nodeId: Number(config.NODE_ID),
      appliedLsn: node.committed.appliedLsn,
      ...r,
      violations: r.violations.length,
      details: r.violations,
    };
  });

  // ── Protocolo entre réplicas ───────────────────────────────────────────────

  app.post('/internal/election', async (request) => node.onElection(parseOrThrow(electionBody, request.body)));
  app.post('/internal/coordinator', async (request) => node.onCoordinator(parseOrThrow(coordinatorBody, request.body)));
  const replicate = async (request: FastifyRequest) => {
    const body = parseOrThrow(replicateBody, request.body);
    return node.onReplicate({ ...body, entries: body.entries as unknown as LogEntry[] });
  };
  // Una sola entrada puede superar el bodyLimit global (256 KB): p. ej. crear un evento grande.
  const replicationBody = { bodyLimit: 8 * 1024 * 1024 };
  app.post('/internal/heartbeat', replicationBody, replicate);
  app.post('/internal/replicate', replicationBody, replicate);
  app.get('/internal/log', async (request) => {
    const q = parseOrThrow(logQuery, request.query, 'query');
    return node.readLogFrom(q.from, q.limit);
  });

  app.get('/internal/tx/:txId', async (request, reply) => {
    const { txId } = parseOrThrow(txParams, request.params, 'path');
    return onLeader(
      request,
      reply,
      async () => {
        node.requireLeader();
        return { kind: 'tx', tx: node.txView(txId), leaderId: Number(config.NODE_ID), term: node.term };
      },
      sendTx(reply, 200),
    );
  });
}
