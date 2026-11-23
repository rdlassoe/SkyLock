# ADR-0005 — booking: 2PC con write-ahead log, recovery daemon y compensación (saga)

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Requisitos:** RF-BOOK-01..10, RNF-01, RNF-05

## Contexto

Una reserva toca dos participantes con estado propio: **seat-lock** (asientos) y
**billing** (dinero). Necesitamos atomicidad (o se vende y se cobra, o ninguno) con un
coordinador que puede morir en cualquier punto.

## Decisión

### 1. Protocolo
| Fase | seat-lock | billing |
|---|---|---|
| prepare | `POST /v1/locks` (lock con TTL, devuelve `fencingToken`) | `POST /v1/authorizations` (hold, devuelve `authId`, `epoch`) |
| commit | `POST /v1/locks/:txId/confirm` | `POST /v1/authorizations/:authId/capture` |
| abort | `DELETE /v1/locks/:txId` | `POST /v1/authorizations/:authId/void` |
| status | `GET /internal/tx/:txId` | `GET /internal/tx/:txId` |
| compensate | `POST /v1/locks/:txId/compensate` | `POST /v1/authorizations/:authId/refund` |

Orden por reserva (RF-BOOK-07 incluido):
1. Validar `Idempotency-Key`; si existe → devolver respuesta original (RF-BOOK-05).
2. Rechazo rápido (RF-BOOK-09): si el último health de algún participante es `ready=false`
   → `503` + `Retry-After`, **sin** crear transacción.
3. `POST pricing /demand` + `GET pricing` (timeout 300 ms; si pricing falla se usa el
   último precio cacheado ≤ 30 s, si no hay → `503`). El precio queda **congelado** en la tx.
4. Persistir `INIT` → `PREPARING` en `transactions` + `tx_log` (**WAL antes de actuar**, RF-BOOK-02).
5. `Promise.allSettled([prepareSeat, prepareBilling])` con timeout 1500 ms cada uno.
6. Persistir la **decisión** (`COMMIT` o `ABORT`) — este `UPDATE` es el *commit point*.
7. Ejecutar la fase 2 en paralelo, reintentando con backoff hasta éxito o resolución heurística.
8. `COMMITTED` / `ABORTED` / `COMPENSATED`.

Multi-asiento (RF-BOOK-08): **un** `POST /v1/locks` con todos los `seatIds` (seat-lock lo
aplica como una sola entrada de log: todo o nada). `QUORUM_MODE=all` es el default y el
único seguro para reservas: con 2 participantes, "mayoría" = 2 de todos modos.
`majority_of_participants` existe solo como modo experimental documentado (sería
incorrecto para dinero/asientos) y está bloqueado si `NODE_ENV=production`.

### 2. Máquina de estados
`INIT → PREPARING → PREPARED → COMMITTING → COMMITTED`
`PREPARING|PREPARED → ABORTING → ABORTED`
`COMMITTING → COMPENSATING → COMPENSATED`
`* → UNKNOWN` (in-doubt: el coordinador no puede determinar el resultado de un participante)

### 3. Timeouts (RF-BOOK-04)
Prepare 1500 ms, commit 1000 ms por intento, deadline global 4000 ms (`X-Deadline-Ms`).
Si el deadline expira antes del commit point → `ABORTING`. **Después** del commit point
el deadline del cliente ya no puede abortar: se responde `202 {status:"COMMITTING"}` y el
recovery daemon termina. (Responder "abortado" tras decidir commit sería mentir.)

### 4. Recovery daemon (RF-BOOK-03)
Cada 2 s: transacciones en `PREPARING|PREPARED|COMMITTING|ABORTING|COMPENSATING` con
`updated_at < now − 2×timeout`, `FOR UPDATE SKIP LOCKED` (booking es una instancia, pero
así queda listo para N):
- `PREPARING` sin decisión persistida → **abort presunto** (presumed abort): consultar
  participantes, abortar a todos los que prepararon. Seguro porque nadie recibió commit.
- `COMMITTING` → re-enviar commit (idempotente) a quien no confirmó.
- `ABORTING` → re-enviar abort (idempotente).
- Si un participante responde `UNKNOWN_TX` en commit → se marca `UNKNOWN` y se alerta
  (`booking_indoubt_total`); nunca se "adivina".

### 5. Compensación (RF-BOOK-06) — cuándo y por qué
En 2PC, un participante que preparó **prometió** poder confirmar. Con leases, esa promesa
caduca: el lock expira a los 10 s y el hold a los 30 s. Si tras el commit point:
- seat-lock confirmó y billing responde `HOLD_EXPIRED`/`VOIDED` (decisión heurística del
  participante), o
- billing capturó y seat-lock responde `STALE_FENCING_TOKEN` (lock expirado y reasignado),

entonces no se puede completar el commit → **saga de compensación**: `compensate` del asiento
y `refund`/`void` del cobro, ambos idempotentes por `txId`, registrados en `tx_log`,
estado final `COMPENSATED`, `booking_compensations_total++`.
Para que esto sea raro, mientras la tx está en `PREPARED|COMMITTING` booking **renueva**
el lock cada `LOCK_RENEW_INTERVAL_MS=3000` (tradeoff #6 del ATAM).

### 6. Idempotencia end-to-end
`Idempotency-Key` del cliente → `transactions.id` derivado (`uuidv5(key, NAMESPACE)`) →
el mismo `txId` se usa con seat-lock y billing. Así, un reintento a cualquier nivel cae en
la misma tx y en el mismo lock/hold.

## Alternativas descartadas

| Alternativa | Razón |
|---|---|
| Saga pura (sin 2PC) | El prompt exige 2PC; además la saga expone estados intermedios visibles (asiento vendido sin cobro durante segundos). |
| 3PC | Requiere red síncrona para ser no bloqueante; en una red con particiones no aporta garantías reales y duplica mensajes. |
| Outbox + broker | Sin broker por decisión del stack (ADR-0001). |
| Coordinador replicado | Fuera de alcance; booking es SPOF de *decisión* (no de datos) — riesgo R-03 mitigado con WAL + recovery. |

## Impacto ATAM
Tradeoff #3 (2PC vs Saga): atomicidad fuerte vs. bloqueo del coordinador. Sensibilidad:
timeouts de prepare/commit, `RECOVERY_INTERVAL_MS`, TTL de lock vs. duración de commit.

## Notas de implementación (F5) — y cuatro hallazgos que el checkpoint destapó

**Implementado tal como se decidió:**
- WAL antes de actuar.
- Commit point = persistir `decision=COMMIT`. Una restricción de BD lo garantiza:
  `CHECK NOT (decision='COMMIT' AND state IN ('ABORTING','ABORTED'))`.
- Abort presunto en el recovery.
- Compensación solo tras una promesa rota (lease o hold vencido).
- `txId = uuidv5(Idempotency-Key)`.
- Afinidad de réplica de pricing por txId (mitiga R-05).
- Precio por asiento según la zona codificada en `seatId` (`evento:zona:número`).

**Hallazgos (todos con test de regresión):**

1. **Bug de exclusión mutua en seat-lock (el más grave).** El líder planificaba un lote entero
   contra su estado *tip* y solo después aplicaba las entradas. Con un asiento recién liberado
   (`RELEASE` de un abort) y dos `LOCK` en el lote siguiente, ambos lo veían libre. El segundo
   era una "apply anomaly" pero el cliente recibía `201` con token `null`.
   - **No hubo sobreventa:** la máquina de estados replicada rechazó el segundo LOCK, y por eso
     las invariantes de F2/F3 seguían en 0.
   - **Pero el coordinador creía tener un voto válido** y la transacción quedaba atascada en
     COMMITTING.
   - En F2 no apareció porque nunca se liberaban asientos. Corregido en ADR-0003 (nota 8).
2. **Una transacción atascada para siempre.** Un `400` al confirmar se trataba como transitorio
   y el recovery lo reintentaba indefinidamente. Ahora un `400` es permanente (⇒ compensación) y
   un voto "sí" sin fencing token se cuenta como "no". Las 3 transacciones atascadas de la corrida
   fallida terminaron **solas** en COMPENSATED tras desplegar la corrección.
3. **Throughput de billing.** Con una réplica síncrona por escritura, 1000 reservas concurrentes
   (≈ 2000 escrituras) hacían vencer los prepare: 598/1000 abortos por `503`. Ahora hay **group
   commit**: un append + una réplica por lote, y las escrituras sobre la misma clave nunca
   comparten lote. Resultado: 50/50 vendidos en las 4 corridas siguientes.
4. **Un `/v1/replication/state` O(n) saturaba billing.** La huella del ledger se recalculaba
   hasheando las ~15 000 autorizaciones en cada consulta. Ahora es un hash encadenado O(1) por
   entrada aplicada.

Además, un bug del failover-controller (ADR-0006): solo comprobaba `/health/ready` del primario.
Al recrear ambos contenedores de billing, los dos volvían PASSIVE y "sanos", y nadie promovía a
ninguno. Ahora también verifica el **rol**.

**Riesgo residual R-13 (prepare tardío):** si un prepare llega al participante *después* de que el
abort de esa tx ya se procesó (por ejemplo, encolado detrás de una latencia), queda un lock o hold
huérfano. Los **leases** lo resuelven: el lock expira a los 10 s y el hold a los 30 s, sin venta
ni cobro. Es la red de seguridad que justifica usar leases y no locks indefinidos.

**Evidencia:** `packages/booking/src/domain/coordinator.test.ts` (16 tests; las mutaciones "el abort
no revierte billing" y "el recovery aborta tras el commit point" fallan 4 y 3 tests) y
`scripts/f5-checkpoint.ts` → `artifacts/f5/`.
