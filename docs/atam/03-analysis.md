# ATAM 03 — Análisis: enfoques, sensibilidad, tradeoffs, riesgos y tácticas

> Todas las cifras salen de artefactos en `artifacts/` (checkpoints F2–F8, caos CH-01..CH-10,
> k6) generados contra el stack real en Docker Desktop (Windows 11, WSL2). Rangos = varias
> corridas. Lo que no se pudo medir está marcado **NO VERIFICADO**.

## 1. Enfoques arquitectónicos por atributo

### 1.1 Corrección / consistencia
| Enfoque | Por qué | Evidencia |
|---|---|---|
| **Gestor de locks replicado** (seat-lock): líder único por Bully, activación por **quórum de mayoría**, log replicado estilo Raft (AppendEntries + NOOP de término, regla de commit del término actual) | La exclusión mutua debe sobrevivir a la caída del líder y a particiones; Bully puro no lo garantiza | F2: 500 peticiones concurrentes al mismo asiento ⇒ **1** éxito, 499 × 409; F5: 1000 sobre 50 ⇒ **50 vendidos** |
| **Fencing token** `(term << 32) \| lsn` en cada lock, verificado en el commit | Un lock concedido por un líder depuesto no puede confirmarse | F5 `X-TOKEN`: 0 COMMITTED con token distinto del SOLD |
| **2PC con WAL** en booking (commit point = `decision=COMMIT` persistido), presumed abort, recovery daemon, **saga** de compensación si el commit es imposible | Atomicidad asiento ↔ cobro con participantes heterogéneos | F5: prepare 500 ⇒ ABORTED sin cobro; lease vencido ⇒ COMPENSATED + REFUNDED |
| **Epoch fencing** en billing vía replicación síncrona | Un primario zombi no puede cobrar tras un failover | F4 `ZOMBIE-1..3`: 409, el cobro no existe en el primario real |
| **Gossip push-pull con LWW por registro y demanda por origen**; el precio es *derivado*, no replicado | Convergencia sin líder; sumar demanda sin perder incrementos concurrentes | F3: convergencia 264–370 ms, demanda 15/15/15 en las 3 réplicas, LWW correcto al sanar |
| **Idempotencia extremo a extremo** `txId = uuidv5(Idempotency-Key)` | Los reintentos del edge no duplican reservas ni cobros | NR-02; F4 `DOUBLE` = 0 con 7 reintentos |

### 1.2 Disponibilidad
| Enfoque | Por qué | Evidencia |
|---|---|---|
| Redundancia activa (3 seat-lock, 3 pricing) y pasiva (billing activo-pasivo) | Tolerar la caída de 1 nodo por servicio | CH-01, CH-04, CH-05 PASS |
| Detección por heartbeat (200 ms × 5) + lease del líder (900 ms) | Elección rápida sin depender de un orquestador externo | CH-01/F2/demo: elección **1.35–2.58 s** (1.75 s con 200 ms × 3, descartado por R-24) |
| Failover-controller (Docker SDK) que mueve el alias `billing` | Failover automático real, no manual (§13) | F4: RTO **1.60–1.68 s**; desglose detección 1.5 s + promoción 4 ms + alias 93 ms |
| Self-heal por reconciliación contra plantillas capturadas al arrancar | Volver al estado deseado sin intervención | CH-08: recreado en **1.2–2.5 s**, reincorporado en 1.5–2.8 s |
| Edge: p2c, retries con jitter + **retry budget**, **circuit breaker** por conteo + tasa + volumen, outlier ejection, caché stale de precios | Disponibilidad percibida ante fallos parciales sin tormentas | F6: RNF-08 96.3–99.0 % con 1.36–1.43×; CH-03/06/09 PASS |

### 1.3 Rendimiento
| Enfoque | Por qué | Evidencia |
|---|---|---|
| **Lotes en el líder** de seat-lock (varios comandos por AppendEntries) | El líder es escritor único: amortizar el RTT de replicación | F5: 1000 reservas contendidas en 5.2 s de pared |
| **Group commit** en billing (lotes por clave) | Sin lotes, 598/1000 abortos por timeout (F5); con lotes 0 | F5 `SOLD-1`/`X-BILL` |
| Prepare en **paralelo** a seat-lock y billing | 2PC cuesta max(prepare), no la suma | Cascada F8: prepare seat-lock ∥ billing |
| Lecturas en seguidores (`/seats`) y réplicas de pricing | Escalar lecturas sin cargar al líder | k6: **499 RPS** sostenidos, **0 × 5xx**, p95 17 ms, p99 154 ms (RNF-03) |
| Pools (undici keep-alive, pg), resolución DNS c-ares con caché de 1 s | Reducir overhead por petición; ver S-15 | CH-01/CH-04 tras el cambio (§4) |

### 1.4 Testabilidad / observabilidad
Inyección de fallos en 3 capas (Toxiproxy por enlace dirigido, `/internal/faults` con TTL, Docker SDK),
orquestador con **aserciones declarativas, rollback garantizado y verificación post-rollback**,
`traceparent` + `X-Request-Id` en todo salto, `tx_log` por fase, bus de eventos SSE agregado en el
edge, endpoints `/v1/audit/*` para invariantes sin tocar las bases de datos.

### 1.5 Seguridad básica / modificabilidad
JWT HS256 en el edge, rate limit por usuario e IP, `X-Chaos-Token` (comparación en tiempo constante)
y allowlist por label para el caos, un rol de Postgres por servicio con `REVOKE CONNECT`, validación
Zod en toda entrada. Capas `domain/infra/routes` por servicio, configuración por entorno (A/B sin
recompilar), contratos OpenAPI validados con Redocly en `pnpm verify`.

## 2. Puntos de sensibilidad (medidos)

| ID | Parámetro (valor final) | Atributo | Qué se midió | Fuente |
|---|---|---|---|---|
| S-01 | Heartbeat 200 ms × **5** misses (antes 3) | Disponibilidad | Con 3: elección 1.75 s, pero el lease se perdía bajo ráfagas (R-24). Con 5: elección **1.35–2.58 s**, F4→F5 3/3 PASS. El líder estrangulado a 0.05 CPU **no** se depone (fallo gris, R-16) | CH-01, CH-07, F2, F5 |
| S-03 | Lease del líder **900 ms** < sospecha 1000 ms (antes 500 < 600) | Seguridad de lecturas vs disponibilidad | ≤ 1 líder **por término** en CH-02/07/10; con 500 ms, ACKs lentos bajo ráfaga ⇒ lease perdido (R-24); minoría READ_ONLY 0.81–1.10 s | CH-02/07/10, ADR-0003 rev. final |
| S-04 | Quórum 2 de 3 | Seguridad vs disponibilidad | Minoría READ_ONLY en 365–544 ms; mayoría con líder en 92–149 ms | F2 `SPLIT-*`, CH-02, CH-10 |
| S-05 | `LOCK_TTL_MS` 10 s + renovación | Corrección vs disponibilidad | Lease vencido antes del commit ⇒ saga COMPENSATED + REFUNDED (sin venta sin cobro) | F5 `SAGA` |
| S-06 | Gossip 500 ms × fanout 2 | Convergencia | 264–838 ms (F3, CH-05); con réplica caída 264 ms | F3, CH-05 |
| S-08 | `RETRY_BUDGET_RATIO` **0.5** | Éxito vs amplificación | 0.5 ⇒ 96.3–99.0 % / 1.36–1.43×; 0.1 ⇒ 79–83 % / 1.17× | F6 A/B (6 corridas) |
| S-09 | CB: 5 fallos ∧ **70 %** ∧ **50** peticiones | Detección vs falsos positivos | Volumen 20 ⇒ ~1 de cada 3 ráfagas de F6 abría el circuito por azar (R-15); simulación: 6.4 % (20) → 0.29 % (50). Con tasa 0.5, CH-06 (50 % de cortes) quedaba en el umbral (FAIL 66 %); con 0.7: P(apertura) 0.4 % a p = 0.5 y 100 % a p ≥ 0.9 | F6, CH-06, CH-09, `edge.test.ts`, ADR-0008 |
| S-21 | `CB_OPEN_MS` 5000 → **2500** | Disponibilidad tras cortes breves vs protección | Recuperación ≈ corte + tiempo abierto: CH-04 8.27 s (FAIL) → 2.5–5.4 s; CH-09 sigue < 0.5× de amplificación | CH-04, CH-09 (regresión final) |
| S-12 | Failover: 3 fallos × 500 ms | RTO billing | Detección 1.50 s de un RTO de 1.60–1.68 s | F4, CH-04 |
| S-15 | Connect timeout 1 s + **DNS c-ares** | Disponibilidad (RTO) | undici por defecto: RTO 10.6 s (F4). `getaddrinfo` bloqueante: CH-01 sin recuperar escrituras en 15 s (3/3); c-ares: **1.5–1.7 s** | F4, CH-01 |
| S-16 | Group commit `WRITE_BATCH_MAX` 200 | Rendimiento | Sin lotes 598 abortos / 1000; con lotes 0 | F5 |
| S-17 | Histéresis de readiness (2 sondeos) | Disponibilidad | Un sondeo de 300 ms fallido generaba ráfagas de 503 en 1–3 ms | CH-03 (F7) |
| S-18 | Pool de Postgres: pre-calentado + sin cierre por inactividad | Rendimiento / disponibilidad en frío | Arranque en frío a 200 RPS: 12.3 % de fallos (504 ⇒ circuito abierto) → **0.03 %** con el pool pre-calentado | k6 `*-cold.json`, `*-cold-warmpool.json` |
| S-19 | `keepAliveTimeout` del cliente HTTP 10 s → 60 s | Rendimiento tras inactividad | Ráfaga tras 60 s sin tráfico: fallos 1.15 % → 0.04 %, p99 956 → 797 ms, p95 ≈ igual (441/436). Una corrida por variante: **no concluyente** | k6 `*-after-idle60s*.json` |
| S-20 | Presupuesto de bytes por AppendEntries (192 KB) y máx. 5000 asientos por evento | Disponibilidad (vivacidad del líder) | Sin límite: una entrada de 15 600 asientos ⇒ 413 en los seguidores ⇒ **livelock** (13+ términos en 8 s, después indefinido). Con límite: evento de 5000 creado en 175 ms, 0 elecciones | `node.test.ts` (takeEntries), §4 R-20 |
| S-14 | Toxiproxy en todos los enlaces | Rendimiento | **NO VERIFICADO** como A/B aislado (no se desplegó una variante sin proxy); su coste está incluido en todas las latencias medidas | — |

## 3. Tradeoff points

### T1. Bully sin quórum vs **con quórum de mayoría**
- **+ Seguridad**: en la partición 1 | 2 la minoría pasa a READ_ONLY (365–544 ms) y nunca hubo dos
  líderes (CH-02, CH-10, F2 `SPLIT-*`). Bully puro elegiría un líder en cada lado.
- **− Disponibilidad**: la minoría rechaza escrituras (`503 NOT_ENOUGH_REPLICAS`); con 2 de 3 nodos
  caídos no se vende. Durante CH-02 el éxito de reservas fue 21.8 % hasta que el tráfico se encaminó
  a la mayoría (escrituras recuperadas en 5.9–6.7 s).
- **− Latencia de elección**: +1 ronda de votos; la elección completa cuesta 1.35–2.58 s, dominada por
  la detección (5 × 200 ms) y los timeouts de elección, no por la ronda de quórum.
- **Decisión**: mantener. Vender dos veces un asiento es peor que no vender durante una partición.

### T2. Replicación **síncrona** de billing
- **+ Durabilidad/seguridad**: RPO = 0 (F4: 200/200 cobros, Σ capturado = Σ recibos); el epoch
  fencing del zombi *depende* de la replicación síncrona (en asíncrono el zombi podría cobrar).
- **− Latencia**: cada escritura espera el ACK del pasivo. Mitigado con group commit (S-16).
  El coste aislado sync vs async **NO VERIFICADO** (no se ejecutó k6 con `SYNC_REPLICATION=false`).
- **− Disponibilidad**: sin pasivo no se podría escribir ⇒ **modo solitario** tras el failover
  (hallazgo F4), que abre una ventana con RPO > 0 (R-12).
- **Decisión**: síncrona + solitario controlado por el controller.

### T3. 2PC vs Saga
- **+ Atomicidad**: 0 asientos vendidos sin cobro y 0 cobros sin asiento en todas las auditorías
  (F5, demo, `verify-invariants`).
- **− Disponibilidad/bloqueo**: un coordinador caído deja tx en PREPARING; mitigado con WAL +
  presumed abort + recovery: 20/20 resueltas tras `docker kill` (F5 `CRASH-*`).
- **− Latencia**: 2 RTT + escrituras de WAL: cascada típica 141 ms (pricing 5 ms, prepare ≈ 64 ms,
  commit ≈ 55 ms) sin carga; bajo contención 20:1, p50 3.1 s / p95 4.9 s (F5).
- **Híbrido**: saga de compensación cuando el commit es imposible (lease vencido).

### T4. Retries agresivos en el edge
- **+ Éxito percibido**: 30 % de errores ⇒ 96.3–99.0 % de éxito con budget 0.5.
- **− Carga**: amplificación 1.36–1.43× (cota teórica 1 + ratio = 1.5).
- **Riesgo de tormenta** controlado: con 100 % de errores la amplificación fue **0.12–0.23×**
  (budget agotado + CB abierto), CH-09 0.016–0.17×.
- **Decisión**: budget 0.5 (no 0.1 del prompt): con 0.1 RNF-08 es inalcanzable (79–83 %).

### T5. Gossip con fanout alto
- **+ Convergencia**: 264–838 ms (objetivo < 3 s) incluso con una réplica caída.
- **− Red**: con N = 3, fanout 2 = difusión total; el overhead es pequeño en valor absoluto. El
  tradeoff real aparece con N grande — **NO VERIFICADO** a escala (solo 3 réplicas desplegadas).

### T6. TTL de locks corto vs largo
- **Corto (+)**: asientos huérfanos (prepare tardío, crash) vuelven en ≤ 10 s sin intervención.
- **Corto (−)**: un commit lento tras el vencimiento obliga a compensar (F5 `SAGA`: COMPENSATED,
  cobro REFUNDED). Con renovación desde booking el caso queda acotado a fallos reales.
- **Largo (−)**: un crash dejaría asientos bloqueados más tiempo. Barrido 3/10/30 s **NO VERIFICADO**.

### T7. Readiness estricta vs tolerante (descubierto en F7)
Marcar un participante "no listo" al primer sondeo fallido da *fail-fast* (+ latencia ante caída
real) pero produce falsos positivos (− disponibilidad, ráfagas de 503). Histéresis de 2 sondeos:
+1 s de detección en el peor caso.

### T9. Durabilidad del log de fases vs latencia (evaluado en F10 y **rechazado**)
Escribir `tx_log` (diagnóstico) con `synchronous_commit=off` ahorraría un fsync por fase. A/B a
200 RPS en caliente, mismas condiciones: **p95 236 ms (síncrono) vs 263 ms (asíncrono)**, p99 282 vs
363 ms: sin ganancia medible ⇒ se mantiene síncrono (`PHASE_LOG_ASYNC_COMMIT=false`). Lección: la
primera corrida "mala" (p95 924 ms) no era el fsync sino el arranque en frío (R-21).

### T8. Volumen mínimo y tasa del circuit breaker (descubierto en F9, cerrado en la regresión final)
Volumen y tasa bajos detectan antes una caída total (+), pero abren por azar ante fallos parciales (−).
Volumen 50 y tasa 0.7: ≤ 0.4 % de aperturas falsas simuladas con hasta 50 % de fallos reales, a cambio
de que un upstream que falla entre el 50 y el 70 % siga recibiendo tráfico (acotado por el retry budget)
y de ≈ 30 intentos más antes de abrir ante una caída total (< 1 s a la tasa de CH-09; amplificación
0.36–0.66× frente a 0.02–0.17× con volumen 20).

## 4. Riesgos

Probabilidad/impacto tras las mitigaciones. Todos los "Dónde" existen en el código.

| ID | Riesgo | Prob. | Impacto | Mitigación implementada | Dónde |
|---|---|---|---|---|---|
| R-01 | Postgres compartido cae ⇒ todo cae | Baja | Alto | Fuera de la allowlist; readiness lo refleja; límite de laboratorio | `docker-compose.yml`, health |
| R-02 | Líder con log incompleto | Baja | Alto | Catch-up desde el quórum antes de activar; regla de commit del término | `seat-lock/src/domain/node.ts` |
| R-03 | Coordinador muere tras el commit point | Media | Medio | WAL + recovery + presumed abort (F5 20/20) | `booking/src/domain/coordinator.ts` |
| R-04 | Doble cobro por zombi | Baja | Alto | Epoch fencing + `tx_id` único (F4 ZOMBIE) | `billing/src/domain/node.ts` |
| R-07 | Toxiproxy cae ⇒ réplicas aisladas | Baja | Alto | `restart: unless-stopped`; `PEER_VIA_TOXIPROXY=false` | compose |
| R-10 | Líder de seat-lock satura (escritor único) | Media | Medio | Lotes + backpressure; ver curva de saturación | `seat-lock/src/domain/node.ts` |
| R-12 | Primario en solitario muere antes de que el pasivo se ponga al día | Baja | Alto | Solitario termina en cuanto el peer confirma el WAL | `billing/src/domain/node.ts` |
| R-15 | Apertura falsa del CB ante fallos parciales | Baja (cerrado) | Alto (RNF-08 cae a ≈ 6 %) | Volumen mínimo 50, tasa 0.7, histéresis de readiness; test estadístico. Tasa efectiva medida ≈ 36 % ⇒ P(apertura) ≈ 0 % con 0.7 | `edge-proxy/src/config.ts`, `participants.ts` |
| R-16 | **Fallo gris**: líder lento pero vivo no se depone | Media | Alto | **No mitigado, ahora medido y reproducible (ATAM v2):** CH-11 inyecta 300 ms en las respuestas de los seguidores al líder ⇒ 3/3 FAIL de disponibilidad: el líder **no se reemplaza** (`leaderReplaced=0`), éxito 83.5–87.8 % (< 90 %), p95 142–189 → 1208–1243 ms; seguridad intacta (≤ 1 líder/término, 0 violaciones) y recuperación inmediata al retirarlo (p95 142–182 ms). Propuesta: deposición por latencia de AppendEntries (phi-accrual) | `chaos-autoscaler/src/scenarios.ts` (CH-11), ADR-0010 |
| R-17 | Rollback de caos ineficaz contamina experimentos | Baja (tras F7) | Alto | Verificación post-rollback con inspect ⇒ DIRTY | `chaos-autoscaler/src/infra.ts` |
| R-18 | Resolución DNS bloqueante tras la caída de un contenedor congela el proceso | Baja (tras F7) | Alto | c-ares no bloqueante con timeout + caché 1 s; `DNS_MODE=system` para volver atrás | `shared/src/http-client.ts` |
| R-19 | Cierre ordenado de 5 s por peticiones en vuelo al parar billing | Media | Bajo | SSE cerrados en `preClose`; Fastify rechaza peticiones nuevas al cerrar; la detección del controller no depende del cierre | `shared/src/events.ts` |

| R-20 | Entrada del log replicado mayor que el bodyLimit ⇒ seguidores responden 413 ⇒ livelock de elecciones | Baja (tras F10) | Crítico (sin escrituras indefinidamente) | Lote acotado por bytes (≥ 1 entrada), bodyLimit 8 MB en rutas internas, ≤ 5000 asientos por evento | `seat-lock/src/domain/node.ts` (`takeEntries`), `routes.ts` |
| R-21 | **Arranque en frío / ráfaga tras inactividad**: picos de latencia ⇒ 504 en el edge ⇒ el CB abre ⇒ rechazo masivo ~5 s | Media | Alto (12 % de fallos en el primer minuto antes de mitigar) | Pool pre-calentado, conexiones ociosas persistentes, keep-alive 60 s. **Residual**: p95 362–866 ms el primer minuto (RNF-02 no se cumple en frío). Propuesta: *slow start* en el balanceador del edge | `shared/src/database-kit.ts`, `db.ts`, `http-client.ts` |
| R-22 | Caché DNS de c-ares (TTL 600 s de Docker) en resolvers de vida larga ⇒ IP vieja de un contenedor recreado durante minutos | Baja (tras F10) | Alto (booking "sin líder" indefinidamente tras recrear seat-lock) | Canal c-ares nuevo por consulta + caché propia de 1 s | `shared/src/http-client.ts`, `chaos-autoscaler/src/billing-probe.ts` |
| R-23 | Sin control de admisión: por encima de la capacidad la sobrecarga se convierte en cola | Baja (tras ATAM v2) | Alto | **Mitigado (ATAM v2):** límite de concurrencia adaptativo AIMD en el edge con 503 + `Retry-After` inmediato. Cuatro A/B: sin control, de 103 a > 4000 errores y en dos de ellos el sistema **no se recuperó solo en > 4 min**; con la configuración entregada (límite 40–80 y clientes que reintentan el 503 con la misma Idempotency-Key), **0 errores en todos los escalones** y recuperación en ≈ 1 s. p95 de lo admitido 293–299 ms con el host limpio y ≈ 460 ms con seat-lock degradado por R-26 (RNF-02 no garantizado bajo sobrecarga). Ver ADR-0010 | `edge-proxy/src/domain/resilience.ts` (`AdaptiveLimiter`), ADR-0010 |

| R-24 | Pérdida del lease del líder de seat-lock bajo ráfaga (1000 concurrentes) por ACKs > 500 ms con el Postgres compartido saturado | Baja (tras el cambio) | Medio (≈ 1.8–3 s READ_ONLY, 394 prepares abortados; 0 violaciones) | Lease 900 ms / sospecha 1000 ms (F4→F5: 2/4 FAIL → 3/3 PASS); coste: +0.3–0.7 s de elección. Mejor solución propuesta: heartbeat por canal propio que no espere la persistencia del lote | `seat-lock/src/config.ts`, ADR-0003 |

| R-25 | **Éxito respondido para un CONFIRM sobrescrito por un líder nuevo** ⇒ reserva COMMITTED y cobrada con el asiento EXPIRED (cobro sin asiento) | Baja (tras el arreglo) | Crítico (corrección) | Waiter ligado al término de su entrada + verificación SOLD en seat-lock y en booking; test determinista que falla sin el arreglo; CH-07 4/4 y 0/383 incoherencias tras él | `seat-lock/src/domain/node.ts` (`drain`), `booking/src/infra/participants.ts`, ADR-0003 |

| R-26 | **Log de seat-lock sin compactación**: crece con cada operación y se mantiene en memoria ⇒ tras ~300 000 entradas cada réplica ocupa ~1 GB, los heartbeats se retrasan, se pierde el lease y hay elecciones en cadena (17 cambios de rol en 20 min bajo carga) | Media (crece con el uso) | Alto (con el log grande el sistema colapsaba ya a 200–300 RPS; con datos limpios aguanta 300 RPS) | **No mitigado** (hallazgo del ATAM v2). Operativo: copia `pg_dumpall` + reinicio de datos (runbook). Propuesta: instantáneas + compactación del log (fase 3 del plan) | `seat-lock/src/domain/node.ts`, `docs/runbook.md` |

| R-27 | **Escritura ambigua del WAL de billing**: el INSERT queda guardado en Postgres pero la llamada falla (*Query read timeout* con la BD saturada) ⇒ la memoria del nodo queda por detrás del disco ⇒ al promoverlo, cada escritura choca con un LSN existente ⇒ **billing bloqueado** y transacciones atascadas en COMPENSATING/ABORTING | Baja (requiere BD saturada + failover) | Crítico (disponibilidad de cobros; la seguridad se mantuvo: I1–I3 e I5 en PASS) | **Corregido:** tras un fallo de escritura el nodo relee lo persistido y realinea su log (también antes de promoverse); 2 tests que fallan sin el arreglo; tras desplegarlo, 90 transacciones atascadas resueltas solas e invariantes 5/5 | `billing/src/domain/node.ts` (`appendWal`, `reconcileIfSuspect`), ADR-0010 |

## 5. No-riesgos (validados con evidencia)

| ID | Decisión que parecía arriesgada | Evidencia |
|---|---|---|
| NR-01 | LWW en pricing perdería demanda concurrente | F3 `DEMAND`: 15 incrementos concurrentes en 3 réplicas ⇒ 15 en todas (slices por origen) |
| NR-02 | Los reintentos del edge duplicarían reservas/cobros | F4 `DOUBLE` 0 con reintentos; `verify-invariants` I3 0 duplicados |
| NR-03 | El fencing token podría repetirse tras una elección | F5 `X-TOKEN` 0; formato `(term << 32) \| lsn` monótono |
| NR-04 | Leer el mapa en seguidores mostraría ventas "perdidas" | F8 `MAP`: 20/20 SOLD vistos por el panel; lag acotado (`X-Applied-Lsn`) |
| NR-05 | El self-heal interferiría con los experimentos | CH-08 PASS; `hold()` del runner, test "no toca contenedores retenidos" |

## 6. Tácticas SEI aplicadas

| Atributo | Táctica (catálogo SEI) | Implementación |
|---|---|---|
| Disponibilidad | Heartbeat; Leader election; Active redundancy | seat-lock (Bully + quórum), pricing ×3 |
| Disponibilidad | Passive redundancy; State resynchronization | billing activo-pasivo, catch-up de WAL |
| Disponibilidad | Rollback; Transactions | 2PC con abort, saga de compensación |
| Disponibilidad | Exception prevention | Fencing tokens, epoch, idempotencia |
| Disponibilidad | Removal from service; Retry; Timeout | Outlier ejection, retries con budget, deadlines por intento |
| Disponibilidad | Escalating restart / Reconfiguration | Self-heal, failover-controller con alias |
| Rendimiento | Introduce concurrency | Prepare en paralelo, lotes en el líder, group commit |
| Rendimiento | Maintain multiple copies | Lecturas en seguidores y réplicas de pricing, caché stale del edge |
| Rendimiento | Bound queue sizes / Manage work requests | Backpressure 429/503, rate limit, circuit breaker |
| Rendimiento | Reduce overhead | Keep-alive, DNS c-ares con caché, huella O(1) del ledger |
| Modificabilidad | Encapsulate; Use an intermediary; Defer binding | `domain/infra/routes`, edge como intermediario, config por entorno |
| Testabilidad | Fault injection; Sandbox; Specialized interfaces | Toxiproxy, `/internal/faults`, compose, `/v1/audit/*` |
| Testabilidad | Record/playback; Instrumentation | Artefactos JSON, timeline, métricas Prometheus, SSE |
| Seguridad | Authenticate actors; Limit access; Limit exposure | JWT, tokens de caos/admin, allowlist, roles de DB |
