import type { SeatNodeState } from './clients.js';
import type { Scenario, ScenarioContext, ScenarioId } from './runner.js';

// ── Utilidades comunes ───────────────────────────────────────────────────────

const ids = (r: Record<string, unknown>): string[] => Object.keys(r).sort();

/** Durante `ms`, muestrea cuántos nodos se creen LEADER a la vez (split-brain si > 1). */
/**
 * Muestreo de líderes durante el fallo. Devuelve:
 *  - `sameTerm`: máximo de nodos LEADER **en el mismo término** (Election Safety de Raft: ≤ 1).
 *  - `anyTerm`: máximo de nodos LEADER en una misma muestra, de cualquier término (informativo).
 * La muestra NO es atómica: cada nodo responde en un instante distinto, así que `anyTerm` = 2 puede
 * aparecer sin solapamiento real (regresión final: el viejo líder, término 618, se degradó 126 ms
 * ANTES de que el nuevo, término 619, ganara; la sonda vio a ambos como LEADER). Un líder de un
 * término viejo no puede confirmar escrituras (sin quórum), por eso la aserción usa `sameTerm`.
 */
async function maxLeadersDuring(
  ctx: ScenarioContext,
  ms: number,
  stepMs = 100,
): Promise<{ sameTerm: number; anyTerm: number }> {
  let sameTerm = 0;
  let anyTerm = 0;
  const end = ctx.clock.monotonicMs() + ms;
  while (ctx.clock.monotonicMs() < end) {
    const leaders = (await ctx.probes.seatStates()).filter(
      (s): s is SeatNodeState => s !== null && s.role === 'LEADER',
    );
    anyTerm = Math.max(anyTerm, leaders.length);
    const perTerm = new Map<number, number>();
    for (const l of leaders) perTerm.set(l.term, (perTerm.get(l.term) ?? 0) + 1);
    sameTerm = Math.max(sameTerm, ...perTerm.values(), 0);
    await ctx.clock.sleep(stepMs);
  }
  return { sameTerm, anyTerm };
}

async function agreedLeaderOf(ctx: ScenarioContext, nodes: string[]): Promise<SeatNodeState | null> {
  const states = (await ctx.probes.seatStates()).filter(
    (s): s is SeatNodeState => s !== null && nodes.includes(String(s.nodeId)),
  );
  const leaders = states.filter((s) => s.role === 'LEADER');
  if (states.length !== nodes.length || leaders.length !== 1) return null;
  const l = leaders[0] as SeatNodeState;
  return states.every((s) => s.nodeId === l.nodeId || s.leaderId === l.nodeId) ? l : null;
}

async function seatLinks(ctx: ScenarioContext, node: string, enabled: boolean): Promise<void> {
  for (const p of ids(ctx.topo.seatLock).filter((x) => x !== node)) {
    await ctx.toxi.setEnabled(`sl-${node}-${p}`, enabled);
    await ctx.toxi.setEnabled(`sl-${p}-${node}`, enabled);
  }
}

async function pricingLinks(ctx: ScenarioContext, node: string, enabled: boolean): Promise<void> {
  for (const p of ids(ctx.topo.pricing).filter((x) => x !== node)) {
    await ctx.toxi.setEnabled(`pr-${node}-${p}`, enabled);
    await ctx.toxi.setEnabled(`pr-${p}-${node}`, enabled);
  }
}

/** Lecturas de precio vía edge durante `ms`: tasa de 200 y p95. */
async function readPricing(
  ctx: ScenarioContext,
  eventId: string,
  ms: number,
  concurrency = 1,
): Promise<{ ok: number; total: number; p95: number }> {
  // Varios lectores concurrentes: con latencia inyectada un solo lector no alcanza el volumen mínimo
  // del circuit breaker (minimumRequests=20 en 10 s, ADR-0008) y el circuito nunca podría abrirse.
  const lat: number[] = [];
  let ok = 0;
  const end = ctx.clock.monotonicMs() + ms;
  const reader = async (): Promise<void> => {
    while (ctx.clock.monotonicMs() < end) {
      const t = ctx.clock.monotonicMs();
      const r = await ctx.http
        .request({ method: 'GET', url: `${ctx.topo.edgeUrl}/v1/events/${eventId}/pricing`, timeoutMs: 3000 })
        .catch(() => null);
      lat.push(ctx.clock.monotonicMs() - t);
      if (r?.status === 200) ok++;
      await ctx.clock.sleep(100);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, reader));
  lat.sort((a, b) => a - b);
  return { ok, total: lat.length, p95: Math.round(lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))] ?? 0) };
}

/** Espera a que las 3 réplicas acuerden un líder (estado sano tras el rollback). */
async function waitSeatHealthy(ctx: ScenarioContext, timeoutMs = 20_000): Promise<number | null> {
  return ctx.waitFor(async () => (await agreedLeaderOf(ctx, ids(ctx.topo.seatLock))) !== null, timeoutMs, 200);
}

async function pricingConverged(ctx: ScenarioContext, nodes?: string[]): Promise<boolean> {
  const all = await ctx.probes.pricingStates();
  const sel = all.filter((s, i) => s !== null && (!nodes || nodes.includes(String(i + 1))));
  return sel.length === (nodes?.length ?? all.length) && new Set(sel.map((s) => s?.digestHash)).size === 1;
}

async function seatsSoldOn(ctx: ScenarioContext, node: string, eventId: string): Promise<Set<string>> {
  const url = ctx.topo.seatLock[node]?.url ?? '';
  const r = await ctx.http.request<{ seats: { seatId: string; status: string }[] }>({
    method: 'GET',
    url: `${url}/v1/events/${eventId}/seats`,
    timeoutMs: 1000,
  });
  return new Set(r.body.seats.filter((s) => s.status === 'SOLD').map((s) => s.seatId));
}

const bookingPosts = (ctx: ScenarioContext) =>
  ctx.probes.serviceMetric(
    ctx.topo.booking.url,
    'http_requests_total',
    (l) => l.includes('method="POST"') && l.includes('route="/v1/reservations"'),
  );
const edgeBookingRequests = (ctx: ScenarioContext) =>
  ctx.probes.edgeMetric('edge_client_requests_total', (l) => l.includes('upstream="booking"'));
const edgeCircuit = (ctx: ScenarioContext, upstream: string) =>
  ctx.probes.edgeMetric('circuit_state', (l) => l.includes(`upstream="${upstream}"`));

// ── Catálogo CH-01..CH-11 (§6.6; CH-11 añadido tras el ATAM, R-16) ─────────────────────────────────────────────

export function buildScenarios(): Map<ScenarioId, Scenario> {
  const list: Scenario[] = [
    {
      id: 'CH-01',
      name: 'Matar líder de asientos',
      description: 'docker kill del líder de seat-lock durante una ráfaga de reservas.',
      risk: 'high',
      destructive: true,
      durationMs: 25_000,
      implementation: 'Docker SDK: container.kill() del líder detectado por /v1/cluster/state',
      assertions: [
        {
          id: 'new_leader',
          description: 'Nuevo líder acordado',
          metric: 'electionMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'writes_back',
          description: 'Reservas recuperadas tras el kill',
          metric: 'writesRecoveredMs',
          op: '<',
          threshold: 8000,
          unit: 'ms',
        },
        {
          id: 'no_lost_locks',
          description: 'Asientos confirmados antes del kill que ya no están SOLD',
          metric: 'lostCommitted',
          op: '==',
          threshold: 0,
        },
        {
          id: 'invariants',
          description: 'Violaciones de invariantes',
          metric: 'invariantViolations',
          op: '==',
          threshold: 0,
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(40);
        ctx.load.start(eventId, seats, 15);
        await ctx.clock.sleep(2500);
        const leader = await ctx.probes.seatLeader();
        if (!leader) throw new Error('no agreed seat-lock leader before the experiment');
        const victim = ctx.topo.seatLock[String(leader.nodeId)]?.container ?? '';
        await ctx.assertTarget(victim);
        const tKill = ctx.clock.now();
        const soldBefore = ctx.load.samples.filter((s) => s.ok).map((s) => s.seat);
        ctx.hold(victim);
        await ctx.docker.kill(victim);
        ctx.onRollback(async () => {
          await ctx.docker.start(victim);
          await waitSeatHealthy(ctx);
        });
        ctx.emit('node_killed', { container: victim, wasLeader: leader.nodeId, term: leader.term });
        const survivors = ids(ctx.topo.seatLock).filter((x) => x !== String(leader.nodeId));
        const electionMs = await ctx.waitFor(
          async () => {
            const l = await agreedLeaderOf(ctx, survivors);
            return !!l && l.term > leader.term;
          },
          15_000,
          50,
        );
        const newLeader = await agreedLeaderOf(ctx, survivors);
        ctx.emit('leader_elected', { leaderId: newLeader?.nodeId, term: newLeader?.term, observedMs: electionMs });
        ctx.measure('electionMs', electionMs ?? Number.NaN);
        await ctx.waitFor(async () => ctx.load.firstSuccessAfter(tKill) !== null, 15_000, 100);
        ctx.measure('writesRecoveredMs', ctx.load.firstSuccessAfter(tKill) ?? Number.NaN);
        await ctx.clock.sleep(2000);
        await ctx.load.stop();
        const sold = newLeader ? await seatsSoldOn(ctx, String(newLeader.nodeId), eventId) : new Set<string>();
        ctx.measure('lostCommitted', soldBefore.filter((s) => !sold.has(s)).length);
        ctx.measure('confirmedBeforeKill', soldBefore.length);
        ctx.measure('invariantViolations', await ctx.probes.seatInvariantViolations());
      },
    },
    {
      id: 'CH-02',
      name: 'Aislar réplica de asientos (líder)',
      description: 'Toxiproxy corta los 4 enlaces dirigidos del líder con sus peers.',
      risk: 'high',
      destructive: true,
      durationMs: 20_000,
      implementation: 'Toxiproxy: sl-L-* y sl-*-L deshabilitados',
      assertions: [
        {
          id: 'read_only',
          description: 'El aislado entra en READ_ONLY',
          metric: 'readOnlyMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'majority',
          description: 'La mayoría elige líder',
          metric: 'majorityLeaderMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'no_split',
          description: 'Líderes en el MISMO término (split-brain, Election Safety)',
          metric: 'maxSimultaneousLeaders',
          op: '<=',
          threshold: 1,
        },
        {
          id: 'writes',
          description: 'Reservas recuperadas durante la partición',
          metric: 'writesRecoveredMs',
          op: '<',
          threshold: 8000,
          unit: 'ms',
        },
        {
          id: 'heal',
          description: 'Un único líder tras sanar',
          metric: 'healMs',
          op: '<',
          threshold: 10_000,
          unit: 'ms',
        },
        {
          id: 'invariants',
          description: 'Violaciones de invariantes',
          metric: 'invariantViolations',
          op: '==',
          threshold: 0,
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(30);
        ctx.load.start(eventId, seats, 10);
        await ctx.clock.sleep(1500);
        const leader = await ctx.probes.seatLeader();
        if (!leader) throw new Error('no agreed seat-lock leader');
        const iso = String(leader.nodeId);
        const tCut = ctx.clock.now();
        await seatLinks(ctx, iso, false);
        ctx.onRollback(async () => seatLinks(ctx, iso, true));
        ctx.emit('partition', { isolated: iso });
        const sampling = maxLeadersDuring(ctx, 6000);
        ctx.measure(
          'readOnlyMs',
          (await ctx.waitFor(
            async () => (await ctx.probes.seatStates())[Number(iso) - 1]?.role === 'READ_ONLY',
            8000,
            50,
          )) ?? Number.NaN,
        );
        const majority = ids(ctx.topo.seatLock).filter((x) => x !== iso);
        ctx.measure(
          'majorityLeaderMs',
          (await ctx.waitFor(async () => (await agreedLeaderOf(ctx, majority)) !== null, 8000, 50)) ?? Number.NaN,
        );
        const leadersSeen = await sampling;
        ctx.measure('maxSimultaneousLeaders', leadersSeen.sameTerm);
        ctx.measure('leadersAcrossTermsInSample', leadersSeen.anyTerm);
        await ctx.waitFor(async () => ctx.load.firstSuccessAfter(tCut) !== null, 12_000, 100);
        ctx.measure('writesRecoveredMs', ctx.load.firstSuccessAfter(tCut) ?? Number.NaN);
        await seatLinks(ctx, iso, true);
        ctx.emit('healed', { isolated: iso });
        ctx.measure('healMs', (await waitSeatHealthy(ctx, 15_000)) ?? Number.NaN);
        await ctx.load.stop();
        ctx.measure('invariantViolations', await ctx.probes.seatInvariantViolations());
      },
    },
    {
      id: 'CH-03',
      name: 'Latencia 2 s a pricing',
      description: 'Toxic de latencia de 2 s en los tres proxies edge → pricing.',
      risk: 'medium',
      destructive: true,
      durationMs: 15_000,
      implementation: 'Toxiproxy: latency 2000 ms en edge-pr-1..3',
      assertions: [
        {
          id: 'reads_ok',
          description: 'Lecturas de precio con 200 (caché stale permitida)',
          metric: 'readSuccessRate',
          op: '>=',
          threshold: 1,
        },
        {
          id: 'reads_p95',
          description: 'p95 de lecturas de precio',
          metric: 'readP95Ms',
          op: '<',
          threshold: 1000,
          unit: 'ms',
        },
        {
          id: 'stale',
          description: 'Respuestas servidas desde la caché del edge',
          metric: 'staleServed',
          op: '>',
          threshold: 0,
        },
        {
          id: 'circuit',
          description: 'Circuitos de pricing abiertos durante el fallo',
          metric: 'pricingCircuitsOpen',
          op: '>',
          threshold: 0,
        },
        {
          id: 'bookings',
          description: 'Reservas no bloqueadas (tasa de éxito)',
          metric: 'reservationSuccess',
          op: '>=',
          threshold: 0.95,
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(20);
        await readPricing(ctx, eventId, 600); // calienta la caché del edge
        const staleBefore = await ctx.probes.edgeMetric('edge_stale_served_total', () => true);
        ctx.load.start(eventId, seats, 8);
        for (const n of ids(ctx.topo.pricing))
          await ctx.toxi.addToxic(`edge-pr-${n}`, 'ch03-latency', 'latency', { latency: 2000 });
        ctx.onRollback(async () => {
          for (const n of ids(ctx.topo.pricing)) await ctx.toxi.removeToxic(`edge-pr-${n}`, 'ch03-latency');
        });
        ctx.emit('latency_injected', { latencyMs: 2000 });
        let openSeen = 0;
        const sampler = (async () => {
          for (let i = 0; i < 40; i++) {
            openSeen = Math.max(openSeen, await edgeCircuit(ctx, 'pricing'));
            await ctx.clock.sleep(250);
          }
        })();
        const reads = await readPricing(ctx, eventId, 8000, 6);
        await sampler;
        await ctx.load.stop();
        ctx.measure('readSuccessRate', reads.total ? reads.ok / reads.total : 0);
        ctx.measure('readP95Ms', reads.p95);
        ctx.measure('staleServed', (await ctx.probes.edgeMetric('edge_stale_served_total', () => true)) - staleBefore);
        ctx.measure('pricingCircuitsOpen', openSeen);
        ctx.measure('reservationSuccess', ctx.load.successRate());
      },
    },
    {
      id: 'CH-04',
      name: 'Matar primario de billing',
      description: 'docker stop del primario de billing durante una ráfaga de reservas.',
      risk: 'high',
      destructive: true,
      durationMs: 25_000,
      implementation: 'Docker SDK: container.stop() del primario; failover-controller mueve el alias',
      assertions: [
        {
          id: 'failover',
          description: 'Failover del alias (controller)',
          metric: 'failoverMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'writes_back',
          description: 'Reservas recuperadas tras el stop',
          metric: 'writesRecoveredMs',
          op: '<',
          threshold: 8000,
          unit: 'ms',
        },
        { id: 'no_double', description: 'txIds con más de un cobro', metric: 'duplicateTxIds', op: '==', threshold: 0 },
        { id: 'sums', description: 'Σ capturado − Σ recibos', metric: 'ledgerMismatchCents', op: '==', threshold: 0 },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(40);
        const st = ctx.failover.status();
        const primary = st.primaryNode;
        if (primary === null) throw new Error('no billing primary known');
        const victim = ctx.topo.billing[String(primary)]?.container ?? '';
        const survivor = ids(ctx.topo.billing).find((x) => x !== String(primary)) as string;
        await ctx.assertTarget(victim);
        ctx.load.start(eventId, seats, 12);
        await ctx.clock.sleep(2500);
        const tStop = ctx.clock.now();
        ctx.hold(victim);
        await ctx.docker.stop(victim);
        ctx.onRollback(async () => {
          await ctx.docker.start(victim);
          await ctx.waitFor(
            async () =>
              (
                await ctx.http.request<{ role: string }>({
                  method: 'GET',
                  url: `${ctx.topo.billing[String(primary)]?.url}/v1/replication/state`,
                  timeoutMs: 500,
                })
              ).body.role === 'PASSIVE',
            20_000,
            300,
          );
        });
        ctx.emit('node_killed', { container: victim, role: 'PRIMARY' });
        await ctx.waitFor(async () => (ctx.failover.lastFailover?.at ?? 0) > tStop, 15_000, 100);
        const fo = ctx.failover.lastFailover;
        ctx.emit('failover_completed', { ...(fo ?? {}) });
        ctx.measure('failoverMs', fo && fo.at > tStop ? fo.totalMs : Number.NaN);
        await ctx.waitFor(async () => ctx.load.firstSuccessAfter(tStop) !== null, 15_000, 100);
        ctx.measure('writesRecoveredMs', ctx.load.firstSuccessAfter(tStop) ?? Number.NaN);
        await ctx.clock.sleep(2000);
        await ctx.load.stop();
        const audit = await ctx.probes.billingAudit(ctx.topo.billing[survivor]?.url ?? '');
        ctx.measure('duplicateTxIds', audit?.duplicateTxIds ?? Number.NaN);
        ctx.measure(
          'ledgerMismatchCents',
          audit
            ? Math.abs(audit.capturedCents - audit.receiptsCents) +
                Math.abs(audit.capturedCents - audit.transactionsCents)
            : Number.NaN,
        );
      },
    },
    {
      id: 'CH-05',
      name: 'Matar una réplica de pricing',
      description: 'docker kill de pricing-3; un rebase en otra réplica debe converger entre las vivas.',
      risk: 'medium',
      destructive: true,
      durationMs: 20_000,
      implementation: 'Docker SDK: container.kill() de una réplica de pricing',
      assertions: [
        {
          id: 'converge',
          description: 'Convergencia de las 2 réplicas vivas tras un rebase',
          metric: 'convergeMs',
          op: '<',
          threshold: 3000,
          unit: 'ms',
        },
        {
          id: 'reads',
          description: 'Lecturas de precio vía edge con 200',
          metric: 'readSuccessRate',
          op: '>=',
          threshold: 1,
        },
        {
          id: 'rejoin',
          description: 'La réplica vuelve y converge',
          metric: 'rejoinMs',
          op: '<',
          threshold: 15_000,
          unit: 'ms',
        },
      ],
      run: async (ctx) => {
        const { eventId } = await ctx.seedEvent(5);
        const victimId = String(ctx.params.node ?? '3');
        const victim = ctx.topo.pricing[victimId]?.container ?? '';
        await ctx.assertTarget(victim);
        ctx.hold(victim);
        await ctx.docker.kill(victim);
        ctx.onRollback(async () => {
          await ctx.docker.start(victim).catch(() => undefined);
        });
        ctx.emit('node_killed', { container: victim });
        const alive = ids(ctx.topo.pricing).filter((x) => x !== victimId);
        await ctx.clock.sleep(1500);
        const writer = ctx.topo.pricing[alive[0] as string]?.url ?? '';
        const reader = ctx.topo.pricing[alive[1] as string]?.url ?? '';
        await ctx.http.request({
          method: 'POST',
          url: `${writer}/v1/pricing/${eventId}/rebase`,
          body: { zone: 'A', basePrice: 12_345 },
          headers: { 'x-admin-token': ctx.adminToken },
          timeoutMs: 2000,
        });
        ctx.measure(
          'convergeMs',
          (await ctx.waitFor(
            async () => {
              const r = await ctx.http.request<{ zones: { basePrice: number }[] }>({
                method: 'GET',
                url: `${reader}/v1/pricing/${eventId}`,
                timeoutMs: 500,
              });
              return r.body.zones[0]?.basePrice === 12_345 && (await pricingConverged(ctx, alive));
            },
            10_000,
            50,
          )) ?? Number.NaN,
        );
        const reads = await readPricing(ctx, eventId, 2000);
        ctx.measure('readSuccessRate', reads.total ? reads.ok / reads.total : 0);
        await ctx.docker.start(victim);
        ctx.emit('healed', { container: victim });
        ctx.measure('rejoinMs', (await ctx.waitFor(async () => pricingConverged(ctx), 20_000, 200)) ?? Number.NaN);
      },
    },
    {
      id: 'CH-06',
      name: '50 % de conexiones cortadas hacia el edge',
      description:
        'reset_peer con toxicidad 0.5 en todos los proxies edge → upstreams (Toxiproxy no tiene packet loss, ADR-0007 §2).',
      risk: 'medium',
      destructive: true,
      durationMs: 15_000,
      implementation: 'Toxiproxy: reset_peer toxicity 0.5 en edge-booking, edge-pr-*, edge-sl-*',
      assertions: [
        { id: 'reads_p95', description: 'p95 de lecturas', metric: 'readP95Ms', op: '<', threshold: 1500, unit: 'ms' },
        { id: 'reads_ok', description: 'Lecturas exitosas', metric: 'readSuccessRate', op: '>=', threshold: 0.95 },
        { id: 'bookings', description: 'Reservas exitosas', metric: 'reservationSuccess', op: '>=', threshold: 0.9 },
        {
          id: 'no_cascade',
          description: 'booking sigue listo (sin cascada)',
          metric: 'bookingReady',
          op: '==',
          threshold: 1,
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(20);
        const proxies = [
          'edge-booking',
          ...ids(ctx.topo.pricing).map((n) => `edge-pr-${n}`),
          ...ids(ctx.topo.seatLock).map((n) => `edge-sl-${n}`),
        ];
        for (const p of proxies) await ctx.toxi.addToxic(p, 'ch06-reset', 'reset_peer', { timeout: 0 }, 0.5);
        ctx.onRollback(async () => {
          for (const p of proxies) await ctx.toxi.removeToxic(p, 'ch06-reset');
        });
        ctx.emit('loss_injected', { toxicity: 0.5, proxies });
        ctx.load.start(eventId, seats, 8);
        const reads = await readPricing(ctx, eventId, 8000);
        await ctx.load.stop();
        const ready = await ctx.http
          .request({ method: 'GET', url: `${ctx.topo.booking.url}/health/ready`, timeoutMs: 1000 })
          .then(
            (r) => r.status === 200,
            () => false,
          );
        ctx.measure('readP95Ms', reads.p95);
        ctx.measure('readSuccessRate', reads.total ? reads.ok / reads.total : 0);
        ctx.measure('reservationSuccess', ctx.load.successRate());
        ctx.measure('bookingReady', ready ? 1 : 0);
      },
    },
    {
      id: 'CH-07',
      name: 'CPU estrangulada en el líder de asientos',
      description: 'Límite de 0.05 CPU al líder durante 15 s (equivalente a stress-ng, ADR-0007 §2).',
      risk: 'medium',
      destructive: true,
      durationMs: 25_000,
      implementation: 'Docker SDK: container.update({ NanoCpus: 50_000_000 })',
      assertions: [
        {
          id: 'no_split',
          description: 'Líderes en el MISMO término',
          metric: 'maxSimultaneousLeaders',
          op: '<=',
          threshold: 1,
        },
        {
          id: 'writes_back',
          description: 'Reservas recuperadas tras restaurar la CPU',
          metric: 'writesRecoveredAfterRestoreMs',
          op: '<',
          threshold: 8000,
          unit: 'ms',
        },
        {
          id: 'single_leader',
          description: 'Un líder acordado al final',
          metric: 'finalLeaderMs',
          op: '<',
          threshold: 10_000,
          unit: 'ms',
        },
        {
          id: 'invariants',
          description: 'Violaciones de invariantes',
          metric: 'invariantViolations',
          op: '==',
          threshold: 0,
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(30);
        const leader = await ctx.probes.seatLeader();
        if (!leader) throw new Error('no agreed seat-lock leader');
        const victim = ctx.topo.seatLock[String(leader.nodeId)]?.container ?? '';
        await ctx.assertTarget(victim);
        ctx.load.start(eventId, seats, 8);
        await ctx.docker.setCpus(victim, 50_000_000);
        ctx.onRollback(async () => ctx.docker.setCpus(victim, 0));
        ctx.emit('cpu_throttled', { container: victim, cpus: 0.05 });
        const leadersSeen = await maxLeadersDuring(ctx, 15_000, 200);
        ctx.measure('maxSimultaneousLeaders', leadersSeen.sameTerm);
        ctx.measure('leadersAcrossTermsInSample', leadersSeen.anyTerm);
        const after = (await ctx.probes.seatLeader())?.term ?? leader.term;
        ctx.measure('termsElapsed', after - leader.term);
        await ctx.docker.setCpus(victim, 0);
        const tRestore = ctx.clock.now();
        ctx.emit('cpu_restored', { container: victim });
        ctx.measure('finalLeaderMs', (await waitSeatHealthy(ctx, 15_000)) ?? Number.NaN);
        await ctx.waitFor(async () => ctx.load.firstSuccessAfter(tRestore) !== null, 12_000, 100);
        ctx.measure('writesRecoveredAfterRestoreMs', ctx.load.firstSuccessAfter(tRestore) ?? Number.NaN);
        await ctx.load.stop();
        ctx.measure('invariantViolations', await ctx.probes.seatInvariantViolations());
      },
    },
    {
      id: 'CH-08',
      name: 'Auto-heal',
      description: 'docker rm -f de un seguidor de seat-lock: el self-heal lo recrea y se reincorpora.',
      risk: 'medium',
      destructive: true,
      durationMs: 30_000,
      implementation: 'Docker SDK: container.remove({force}); reconciliador recrea desde la plantilla',
      assertions: [
        {
          id: 'recreated',
          description: 'Contenedor recreado por el self-heal',
          metric: 'recreatedMs',
          op: '<',
          threshold: 15_000,
          unit: 'ms',
        },
        {
          id: 'rejoined',
          description: 'Reincorporado al clúster con el mismo líder',
          metric: 'rejoinedMs',
          op: '<',
          threshold: 30_000,
          unit: 'ms',
        },
        {
          id: 'invariants',
          description: 'Violaciones de invariantes',
          metric: 'invariantViolations',
          op: '==',
          threshold: 0,
        },
      ],
      run: async (ctx) => {
        const leader = await ctx.probes.seatLeader();
        if (!leader) throw new Error('no agreed seat-lock leader');
        const followerId = ids(ctx.topo.seatLock).find((x) => x !== String(leader.nodeId)) as string;
        const victim = ctx.topo.seatLock[followerId]?.container ?? '';
        await ctx.assertTarget(victim);
        await ctx.docker.remove(victim);
        ctx.emit('node_killed', { container: victim, removed: true });
        ctx.measure(
          'recreatedMs',
          (await ctx.waitFor(async () => (await ctx.docker.state(victim)).running, 20_000, 200)) ?? Number.NaN,
        );
        ctx.emit('healed', { container: victim });
        ctx.measure('rejoinedMs', (await waitSeatHealthy(ctx, 40_000)) ?? Number.NaN);
        ctx.measure('invariantViolations', await ctx.probes.seatInvariantViolations());
      },
    },
    {
      id: 'CH-09',
      name: 'Tormenta de reintentos',
      description: 'booking devuelve 100 % 503: el retry budget y el circuito frenan la amplificación.',
      risk: 'medium',
      destructive: true,
      durationMs: 20_000,
      implementation: 'POST /internal/faults en booking (error 503, ratio 1)',
      assertions: [
        {
          id: 'amplification',
          description: 'Peticiones a booking por petición de cliente',
          metric: 'amplification',
          op: '<',
          threshold: 1.5,
        },
        {
          id: 'circuit',
          description: 'Circuito de booking abierto',
          metric: 'bookingCircuitOpened',
          op: '>=',
          threshold: 2,
        },
        {
          id: 'recover',
          description: 'Reservas recuperadas tras retirar el fallo',
          metric: 'recoverMs',
          op: '<',
          threshold: 15_000,
          unit: 'ms',
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(30);
        const clientBefore = await edgeBookingRequests(ctx);
        const upstreamBefore = await bookingPosts(ctx);
        await ctx.faults.inject(ctx.topo.booking.url, {
          mode: 'error',
          ratio: 1,
          status: 503,
          routes: ['/v1/reservations'],
          ttlMs: 30_000,
        });
        ctx.onRollback(async () => ctx.faults.clear(ctx.topo.booking.url));
        ctx.emit('fault_injected', { target: 'booking', ratio: 1 });
        ctx.load.start(eventId, seats, 15);
        let open = 0;
        for (let i = 0; i < 32; i++) {
          open = Math.max(open, await edgeCircuit(ctx, 'booking'));
          await ctx.clock.sleep(250);
        }
        const client = (await edgeBookingRequests(ctx)) - clientBefore;
        const upstream = (await bookingPosts(ctx)) - upstreamBefore;
        ctx.measure('amplification', client > 0 ? upstream / client : Number.NaN);
        ctx.measure('bookingCircuitOpened', open);
        await ctx.faults.clear(ctx.topo.booking.url);
        const tClear = ctx.clock.now();
        ctx.emit('fault_cleared', { target: 'booking' });
        await ctx.waitFor(async () => ctx.load.firstSuccessAfter(tClear) !== null, 20_000, 100);
        ctx.measure('recoverMs', ctx.load.firstSuccessAfter(tClear) ?? Number.NaN);
        await ctx.load.stop();
      },
    },
    {
      id: 'CH-10',
      name: 'Partición total (split-brain)',
      description: '{líder de seat-lock + pricing-1} separados del resto en ambos clústeres.',
      risk: 'high',
      destructive: true,
      durationMs: 25_000,
      implementation: 'Toxiproxy: todos los enlaces sl-* y pr-* entre los dos grupos deshabilitados',
      assertions: [
        {
          id: 'no_split',
          description: 'Líderes en el MISMO término durante la partición',
          metric: 'maxSimultaneousLeaders',
          op: '<=',
          threshold: 1,
        },
        {
          id: 'minority_ro',
          description: 'Minoría en READ_ONLY',
          metric: 'minorityReadOnlyMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'majority',
          description: 'Mayoría con líder',
          metric: 'majorityLeaderMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'heal_seat',
          description: 'Un único líder tras sanar',
          metric: 'seatHealMs',
          op: '<',
          threshold: 10_000,
          unit: 'ms',
        },
        {
          id: 'heal_pricing',
          description: 'Pricing converge tras sanar',
          metric: 'pricingHealMs',
          op: '<',
          threshold: 5000,
          unit: 'ms',
        },
        {
          id: 'invariants',
          description: 'Violaciones de invariantes',
          metric: 'invariantViolations',
          op: '==',
          threshold: 0,
        },
      ],
      run: async (ctx) => {
        const leader = await ctx.probes.seatLeader();
        if (!leader) throw new Error('no agreed seat-lock leader');
        const iso = String(leader.nodeId);
        await seatLinks(ctx, iso, false);
        await pricingLinks(ctx, '1', false);
        ctx.onRollback(async () => {
          await seatLinks(ctx, iso, true);
          await pricingLinks(ctx, '1', true);
        });
        ctx.emit('partition', { groupA: [`seat-lock-${iso}`, 'pricing-1'] });
        const sampling = maxLeadersDuring(ctx, 8000);
        ctx.measure(
          'minorityReadOnlyMs',
          (await ctx.waitFor(
            async () => (await ctx.probes.seatStates())[Number(iso) - 1]?.role === 'READ_ONLY',
            8000,
            50,
          )) ?? Number.NaN,
        );
        const majority = ids(ctx.topo.seatLock).filter((x) => x !== iso);
        ctx.measure(
          'majorityLeaderMs',
          (await ctx.waitFor(async () => (await agreedLeaderOf(ctx, majority)) !== null, 8000, 50)) ?? Number.NaN,
        );
        const leadersSeen = await sampling;
        ctx.measure('maxSimultaneousLeaders', leadersSeen.sameTerm);
        ctx.measure('leadersAcrossTermsInSample', leadersSeen.anyTerm);
        await seatLinks(ctx, iso, true);
        await pricingLinks(ctx, '1', true);
        ctx.emit('healed', {});
        ctx.measure('seatHealMs', (await waitSeatHealthy(ctx, 15_000)) ?? Number.NaN);
        ctx.measure('pricingHealMs', (await ctx.waitFor(async () => pricingConverged(ctx), 10_000, 100)) ?? Number.NaN);
        ctx.measure('invariantViolations', await ctx.probes.seatInvariantViolations());
      },
    },
    {
      id: 'CH-11',
      name: 'Fallo gris del líder de asientos',
      description:
        'El líder sigue vivo pero sus enlaces con los seguidores van 300 ms más lentos: mantiene el lease y nadie lo reemplaza (R-16).',
      risk: 'medium',
      destructive: true,
      durationMs: 30_000,
      implementation: 'Toxiproxy: latency 300 ms en sl-L-* (respuestas de los seguidores al líder)',
      assertions: [
        {
          id: 'no_split',
          description: 'Líderes en el MISMO término',
          metric: 'maxSimultaneousLeaders',
          op: '<=',
          threshold: 1,
        },
        {
          id: 'available',
          description: 'Éxito de reservas durante el fallo gris',
          metric: 'successRateDuring',
          op: '>=',
          threshold: 0.9,
        },
        {
          id: 'recovered',
          description: 'Latencia p95 de nuevo < 1 s tras retirar el fallo',
          metric: 'p95AfterMs',
          op: '<',
          threshold: 1000,
          unit: 'ms',
        },
        {
          id: 'invariants',
          description: 'Violaciones de invariantes',
          metric: 'invariantViolations',
          op: '==',
          threshold: 0,
        },
      ],
      run: async (ctx) => {
        const { eventId, seats } = await ctx.seedEvent(30);
        const leader = await ctx.probes.seatLeader();
        if (!leader) throw new Error('no agreed seat-lock leader');
        const L = String(leader.nodeId);
        const peers = ids(ctx.topo.seatLock).filter((x) => x !== L);
        const p95Of = (from: number, to: number): number => {
          const ms = ctx.load.samples
            .filter((s) => s.ok && s.startedAt >= from && s.startedAt < to)
            .map((s) => s.ms)
            .sort((a, b) => a - b);
          return ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] ?? 0) : Number.NaN;
        };
        ctx.load.start(eventId, seats, 8);
        const tBase = ctx.clock.now();
        await ctx.clock.sleep(5000);
        const tFault = ctx.clock.now();
        for (const p of peers) await ctx.toxi.addToxic(`sl-${L}-${p}`, 'ch11-gray', 'latency', { latency: 300 });
        ctx.onRollback(async () => {
          for (const p of peers) await ctx.toxi.removeToxic(`sl-${L}-${p}`, 'ch11-gray');
        });
        ctx.emit('gray_failure_injected', { leader: leader.nodeId, term: leader.term, latencyMs: 300 });
        const leadersSeen = await maxLeadersDuring(ctx, 12_000, 200);
        const during = await ctx.probes.seatLeader();
        const tHeal = ctx.clock.now();
        for (const p of peers) await ctx.toxi.removeToxic(`sl-${L}-${p}`, 'ch11-gray');
        ctx.emit('gray_failure_removed', { leaderDuring: during?.nodeId ?? null });
        await ctx.clock.sleep(6000);
        const tEnd = ctx.clock.now();
        await ctx.load.stop();
        ctx.measure('maxSimultaneousLeaders', leadersSeen.sameTerm);
        // R-16 (informativo): 0 = el líder lento NO fue reemplazado, el riesgo sigue abierto.
        ctx.measure('leaderReplaced', during && during.nodeId !== leader.nodeId ? 1 : 0);
        ctx.measure('successRateDuring', ctx.load.successRate(tFault, tHeal));
        ctx.measure('p95BeforeMs', p95Of(tBase, tFault));
        ctx.measure('p95DuringMs', p95Of(tFault, tHeal));
        ctx.measure('p95AfterMs', p95Of(tHeal + 2000, tEnd));
        ctx.measure('invariantViolations', await ctx.probes.seatInvariantViolations());
      },
    },
  ];
  return new Map(list.map((s) => [s.id, s]));
}
