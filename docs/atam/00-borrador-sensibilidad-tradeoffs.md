# ATAM — Borrador F0: puntos de sensibilidad, tradeoffs y riesgos

> **Superado por [03-analysis.md](03-analysis.md)** (versión final con todas las mediciones). Se conserva como registro de las hipótesis de F0.

> **Estado:** borrador de diseño. **Ninguna cifra de esta página está medida todavía.**
> Las columnas "Hipótesis" son predicciones a validar; cada fila indica el experimento
> que la confirmará o refutará. En el informe final (`05-atam-report.md`) toda celda sin
> evidencia se marcará `NO VERIFICADO`.

## 1. Puntos de sensibilidad

| ID | Parámetro | Default | Atributo afectado | Hipótesis (a medir) | Experimento que lo mide |
|---|---|---|---|---|---|
| S-01 | `HEARTBEAT_INTERVAL_MS` × `HEARTBEAT_MISSES_BEFORE_ELECTION` | 200 × 3 | Disponibilidad (RTO), falsos positivos | Bajar a 100×2 reduce RTO pero dispara elecciones espurias con GC/CPU stress | CH-01 y CH-07 con barrido 100/200/400 ms |
| S-02 | `ELECTION_TIMEOUT_MIN/MAX_MS` | 300–600 | Disponibilidad | Rango estrecho ⇒ elecciones simultáneas repetidas | Unit test Bully con reloj simulado + CH-01 |
| S-03 | `LEADER_LEASE_MS` vs ventana de sospecha | 500 < 600 | Seguridad de lecturas vs disponibilidad | Lease ≥ ventana de sospecha ⇒ ventana con 2 "líderes" (solo lecturas; escrituras protegidas por term) | CH-02/CH-10 midiendo solapamiento |
| S-04 | `QUORUM_SIZE` | 2 de 3 | Seguridad vs disponibilidad | 1 ⇒ split-brain posible; 3 ⇒ sin escrituras con un nodo caído | CH-10 con QUORUM_SIZE=1 (experimento negativo controlado) |
| S-05 | `LOCK_TTL_MS` | 10 000 | Disponibilidad de asientos vs corrección | TTL corto libera huérfanos antes, pero expira durante commits lentos ⇒ compensaciones | Carga + latencia billing 2 s, barrido TTL 3/10/30 s |
| S-06 | `GOSSIP_INTERVAL_MS` × `GOSSIP_FANOUT` | 500 × 2 | Consistencia (convergencia) vs red | Convergencia ∝ intervalo; bytes/s ∝ fanout/intervalo | Test de convergencia + `gossip_bytes_total` |
| S-07 | `RETRY_BASE_MS`, `RETRY_CAP_MS`, `RETRY_MAX_ATTEMPTS` | 100, 2000, 3 | Éxito percibido vs carga | Más intentos ⇒ más éxito hasta que la amplificación satura | k6 + fault 30 % (RNF-08) |
| S-08 | `RETRY_BUDGET_RATIO` | **0.5** (prompt: 0.10) | Éxito vs amplificación | **Medido F6:** 0.1 ⇒ éxito 79.7–84 %, amp 1.17×; 0.5 ⇒ éxito 96–99 %, amp 1.37–1.46× (ADR-0008) | `scripts/f6-checkpoint.ts` A/B |
| S-09 | `CB_FAILURE_THRESHOLD`/`CB_FAILURE_RATE`/mínimo | 5 / 50 % / 20 peticiones | Detección vs falsos disparos | **Medido F6:** solo conteo abriría con un 30 % de errores; sin volumen mínimo, 5/8 por azar abrió el circuito (éxito 2.3 %) | ADR-0008 §2 |
| S-10 | `SYNC_REPLICATION` | true | Durabilidad/seguridad vs latencia | Sync añade 1 RTT + fsync a cada escritura de billing | k6 p95 sync vs async; CH-04 |
| S-11 | `PREPARE_TIMEOUT_MS`/`COMMIT_TIMEOUT_MS`/deadline | 1500/1000/4000 | Disponibilidad vs tasa de abort | Prepare corto + billing lento ⇒ aborts falsos | Barrido `BILLING_LATENCY_MS` 50→1500 |
| S-12 | `FAILOVER_FAILURES` × `FAILOVER_CHECK_INTERVAL_MS` | 3 × 500 | RTO billing vs failovers espurios | Detección ≈ 1.5 s del RTO total | CH-04 desglose `detectMs/promoteMs/aliasMs` |
| S-13 | `HEAL_INTERVAL_MS`/`HEAL_GRACE_MS` | 3 s / 15 s | Recuperación vs interferencia con experimentos | Grace corto "cura" en medio de un experimento y lo invalida | CH-08 |
| S-15 | `connect.timeout` del cliente HTTP + resolución DNS | 1 s + c-ares 250 ms | Disponibilidad (RTO de failover) | **Medido F4:** con el default de undici (10 s) el RTO de billing fue 10.6 s; con 1 s + c-ares, 2.1–2.2 s | `scripts/f4-checkpoint.ts` (antes/después en el ADR-0006) |
| S-16 | `WRITE_BATCH_MAX` (group commit de billing) | 200 | Rendimiento vs latencia de cola | **Medido F5:** sin lotes, 1000 reservas ⇒ 598 abortos por timeout; con lotes, 50/50 vendidos | `scripts/f5-checkpoint.ts` |
| S-14 | `PEER_VIA_TOXIPROXY` | true | Testabilidad vs rendimiento | Salto extra añade latencia por enlace | F10: A/B directo vs proxy |

## 2. Tradeoff points (los 6 obligatorios + 2 descubiertos en F0)

| # | Decisión | Atributo + | Atributo − | Razonamiento | Evidencia planificada |
|---|---|---|---|---|---|
| T1 | **Bully + quórum de mayoría** (vs Bully puro) | Seguridad/corrección ante particiones (sin split-brain) | Disponibilidad (minoría sin escrituras), latencia de elección (+1 ronda de ACKs), simplicidad | Bully puro no resiste particiones; el quórum convierte a la minoría en READ_ONLY | CH-02, CH-10; unit tests de transiciones |
| T2 | **Replicación síncrona en billing + modo solitario** | Durabilidad (RPO=0 con ambos vivos) **y** seguridad (fencing del zombi) | Latencia de escritura; RPO > 0 durante el modo solitario tras un failover o caída del pasivo | Hallazgo F0: en async el zombi puede cobrar. Hallazgo F4: sin modo solitario el failover dejaba billing sin escrituras | CH-04; tests zombi/solo; k6 sync vs async |
| T3 | **2PC** (vs Saga pura) | Atomicidad, sin estados intermedios visibles | Disponibilidad (coordinador bloqueante), latencia (2 RTT + WAL) | Recovery + presumed abort + leases acotan el bloqueo | Tests de fallo en prepare/commit/crash coordinador |
| T4 | **Retries agresivos en edge** | Éxito percibido (RNF-08) | Carga/amplificación, riesgo de retry storm | Retry budget + jitter + CB limitan la amplificación | RNF-08, CH-06, CH-09 |
| T5 | **Gossip fanout alto** | Convergencia (RNF-07) | Overhead de red/CPU | Con N=3 fanout 2 = broadcast; el tradeoff se vuelve visible con N grande (simulación) | Test estadístico + `gossip_bytes_total` |
| T6 | **TTL de lock corto vs largo** | Corto: recuperación rápida de asientos huérfanos | Corto: expiración durante commit ⇒ compensaciones; largo: asientos bloqueados tras crash | Renovación desde booking mitiga el lado corto | Barrido S-05 |
| T7 | **Una base Postgres por nodo en una sola instancia** (ADR-0002) | Aislamiento real de réplicas; RNF-10 (memoria) | Disponibilidad: Postgres es SPOF compartido del laboratorio | Trade explícito de entorno, no de arquitectura | Excluido de la allowlist; documentado como límite |
| T8 | **Toxiproxy en todos los enlaces entre réplicas** (ADR-0007) | Testabilidad (particiones asimétricas reales) | Rendimiento (salto extra), disponibilidad (SPOF de laboratorio) | Necesario para que CH-02/CH-10 no sean falsos | F10 A/B (S-14) |

## 3. Riesgos (borrador)

| ID | Riesgo | Prob. | Impacto | Mitigación en diseño | Dónde vivirá en código |
|---|---|---|---|---|---|
| R-01 | Postgres compartido cae ⇒ todo el sistema cae | Baja | Alto | Fuera de la allowlist; health `ready` lo refleja; documentado | `infra/`, health checks |
| R-02 | Bully elige un nodo con log incompleto | Media | Alto (pérdida de locks) | Catch-up desde el quórum antes de activar (ADR-0003 §2) | `seat-lock/src/domain/recovery.ts` |
| R-03 | Coordinador 2PC muere tras el commit point | Media | Medio (tx bloqueada) | WAL + recovery daemon + renovación de leases | `booking/src/domain/recovery.ts` |
| R-04 | Doble cobro por primario zombi | Media | Alto | Epoch fencing vía replicación síncrona + `tx_id UNIQUE` | `billing/src/domain/replication.ts` |
| R-05 | Demanda duplicada si el reintento cae en otra réplica de pricing | Media | Bajo (precio algo más alto) | Afinidad por hash de la key; documentado | `booking/src/infra/pricing-client.ts` |
| R-06 | Failover-controller caído ⇒ sin failover automático | Baja | Medio | Self-heal no lo cubre (no es chaos-target); runbook manual con el mismo código | `chaos-autoscaler/src/domain/failover.ts` |
| R-07 | Toxiproxy caído ⇒ réplicas se ven aisladas ⇒ seat-lock READ_ONLY | Baja | Alto | `restart: unless-stopped`; modo `PEER_VIA_TOXIPROXY=false` | compose + config |
| R-08 | Pausas de GC/event loop retrasan heartbeats ⇒ elecciones espurias | Media | Medio | Umbral de 3 misses; métrica `event_loop_lag_seconds`; alerta | `shared/src/metrics.ts` |
| R-09 | Alias Docker desincronizado (dos contenedores con alias `billing`) | Baja | Medio | Self-heal recrea sin alias; zombi rechaza por epoch; reconciliador del alias | `chaos-autoscaler/src/infra/alias.ts` |
| R-10 | Saturación del líder de seat-lock (único escritor) limita RNF-02 | Media | Medio | Backpressure 429; escrituras por lotes en un solo AppendEntries | `seat-lock/src/domain/node.ts` (`drain`) |
| R-13 | Prepare tardío (llega tras el abort de su tx) deja un lock/hold huérfano | Media bajo carga | Bajo | Leases: lock 10 s, hold 30 s; sin venta ni cobro | seat-lock reaper, billing reaper |
| R-14 | Endpoint de estado con coste O(n) satura el event loop bajo sondeo | Media | Medio | Huella O(1) (hash encadenado); principio: los endpoints sondeados deben ser O(1) | `billing/src/domain/ledger.ts` |
| R-15 | Apertura intermitente del circuito de booking en corridas consecutivas de F6 (2 de 7). **Causa probable hallada en F7**: readiness de participantes sin histéresis (un sondeo de 300 ms fallido ⇒ ráfaga de 503 rápidos de booking ⇒ el CB del edge los cuenta) | Baja (tras la corrección) | Alto para RNF-08 en esas corridas | Histéresis de 2 sondeos (`ReadinessGate`) + ventana del CB en los logs | `booking/src/infra/participants.ts` |
| R-16 | Fallo gris: líder de seat-lock estrangulado (0.05 CPU) sigue renovando el lease y no es depuesto; reservas al 12–25 % de éxito mientras dure (CH-07) | Media | Alto (disponibilidad de escritura) | Aceptado en el laboratorio; mitigación propuesta: deposición por latencia de AppendEntries (p99 > umbral) | `seat-lock/src/domain/node.ts` |
| R-17 | Rollback de caos que no restaura el estado (límite de CPU) contamina experimentos posteriores | Baja (tras la corrección) | Alto (resultados falsos) | Verificación post-rollback con inspect; DIRTY si no se aplica | `chaos-autoscaler/src/infra.ts` |
| R-12 | Primario en modo solitario muere antes de que el peer se ponga al día ⇒ se pierden cobros confirmados en solitario | Baja | Alto | El modo termina en cuanto el peer confirma todo el WAL; métrica de rol/solo | `billing/src/domain/node.ts` |
| R-11 | Una réplica de pricing muere con incrementos de demanda propios sin propagar ni guardar ⇒ se pierden | Baja | Bajo (precio algo más bajo, ventana de 60 s) | Snapshot cada 1 s + gossip cada 500 ms | `pricing/src/domain/gossip.ts` |

## 4. No-riesgos candidatos (a confirmar con evidencia)

- **NR-01** LWW en `PriceRecord` no pierde demanda gracias a los slices por origen (ADR-0004).
- **NR-02** Reintentos del edge no duplican reservas: idempotencia end-to-end por `Idempotency-Key` → `txId` (ADR-0005 §6).
- **NR-03** El fencing token no se repite tras una elección: `(term << 32) | lsn` (ADR-0003 §4).

## 5. Tácticas SEI previstas

| Atributo | Tácticas | Dónde |
|---|---|---|
| Disponibilidad | heartbeat, leader election, active redundancy (seat-lock, pricing), passive redundancy (billing), rollback (abort 2PC), exception prevention (fencing, idempotencia), removal from service (outlier ejection), retry, timeout | seat-lock, billing, booking, edge |
| Rendimiento | introduce concurrency (prepare en paralelo), resource pooling (undici keep-alive, pg pool), bound queue sizes (backpressure), reduce overhead (lecturas en seguidores) | edge, seat-lock, booking |
| Seguridad | limit access (allowlist caos, roles DB), authenticate actors (JWT, tokens), limit exposure (socket solo en chaos) | edge, chaos, postgres |
| Modificabilidad | encapsulate (domain/infra/routes), use an intermediary (edge), defer binding (config por env) | todos |
| Testabilidad | fault injection (Toxiproxy, `/internal/faults`), instrumentation (métricas, SSE, logs), sandbox (compose), specialized interfaces (`/internal/*`, `/v1/audit/*`) | todos |
| Observabilidad (como atributo derivado) | traceparent, request-id, timeline de caos | shared, edge, chaos |
