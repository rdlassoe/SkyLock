# ATAM 04 — Matriz de tradeoffs

| # | Táctica / decisión | Atributo + | Atributo − | Evidencia (test / artefacto) | Decisión |
|---|---|---|---|---|---|
| 1 | Bully **+ quórum de mayoría** (2/3) | Corrección ante particiones (≤ 1 líder) | Disponibilidad de la minoría (READ_ONLY), +1 ronda en la elección | `scripts/f2-checkpoint.ts` (`SPLIT-*`), CH-02, CH-10; `seat-lock/src/domain/node.test.ts` | Mantener |
| 2 | Replicación **síncrona** + epoch fencing en billing | Durabilidad (RPO 0) y no doble cobro | Latencia de escritura; necesita modo solitario tras failover (RPO > 0 temporal) | `scripts/f4-checkpoint.ts` (`RPO`, `DOUBLE`, `ZOMBIE-*`), CH-04 | Mantener; coste sync vs async NO VERIFICADO |
| 3 | **2PC** con WAL + presumed abort + saga | Atomicidad asiento ↔ cobro | Latencia (2 RTT + WAL), bloqueo si cae el coordinador | `scripts/f5-checkpoint.ts` (`PREP`, `COMMIT-T`, `SAGA`, `CRASH-*`); `coordinator.test.ts` | Mantener |
| 4 | Retries con jitter + **retry budget 0.5** | Éxito percibido (96.3–99.0 %) | Amplificación 1.36–1.44× | `scripts/f6-checkpoint.ts` A/B (0.1 ⇒ 79–83 %, 1.17×), CH-09 | 0.5 (desviación justificada del prompt, ADR-0008) |
| 5 | Gossip 500 ms × fanout 2 | Convergencia 264–838 ms | Tráfico de red (todos con todos con N = 3) | `scripts/f3-checkpoint.ts`, CH-05, `pricing.test.ts` | Mantener; escala NO VERIFICADA |
| 6 | Lock TTL 10 s + renovación | Recuperación de asientos huérfanos | Compensaciones si el commit llega tarde | F5 `SAGA` (COMPENSATED + REFUNDED) | Mantener; barrido NO VERIFICADO |
| 7 | Circuit breaker conteo ∧ **tasa 0.7** ∧ **volumen 50**; abierto 2.5 s | Sin aperturas falsas ante fallos parciales (≤ 0.4 % simulado hasta 50 % de fallos); recuperación tras cortes breves (CH-04 8.3 → 2.5–5.4 s) | Un upstream al 50–70 % sigue recibiendo tráfico (lo acota el retry budget); caída total detectada ≈ 30 intentos más tarde | `edge.test.ts`, F6, CH-04, CH-06, CH-09 | 0.7 / 50 / 2500 ms (antes 0.5 / 20 / 5000 ms) |
| 8 | Histéresis de readiness (2 sondeos) | Sin ráfagas de 503 por un sondeo lento | +1 s de detección en el peor caso | `participants.test.ts`, CH-03 | Mantener |
| 9 | **DNS c-ares** no bloqueante en el cliente HTTP | Recuperación tras la caída de un contenedor (CH-01: 1.5–1.7 s; CH-04: 1.3 s) | Dependencia del DNS de Docker (sin `/etc/hosts`); caché 1 s | `http-client.test.ts`, CH-01 (antes: 3/3 FAIL), CH-04 (antes 7.3 s) | Mantener (`DNS_MODE=system` como escape) |
| 10 | Lecturas en seguidores + caché stale en el edge | Throughput de lectura, disponibilidad del precio | Consistencia eventual acotada (lag, `stale=true`) | F8 `MAP`, CH-03 (`staleServed` 307–321), k6 lecturas | Mantener |
| 11 | Toxiproxy en todos los enlaces entre réplicas | Testabilidad (particiones asimétricas reales) | Latencia por salto extra; SPOF de laboratorio | CH-02, CH-10 dependen de ello; coste NO VERIFICADO aislado | Mantener en laboratorio |
| 12 | Una instancia Postgres con una BD por nodo | Aislamiento lógico de réplicas, cabe en 8 GB | SPOF compartido (R-01) | ADR-0002; fuera de la allowlist de caos | Aceptado (límite de entorno) |
| 13 | Self-heal por reconciliación | Vuelta automática al estado deseado | Puede interferir con experimentos ⇒ `hold()` | CH-08, `runner.test.ts` | Mantener |
| 14 | Group commit en billing / lotes en seat-lock | Throughput bajo contención | Latencia de cola por esperar el lote | F5 (sin lotes: 598 abortos/1000) | Mantener |
