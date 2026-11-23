# ADR-0003 — seat-lock: Bully + quórum de mayoría + log replicado + leases + fencing

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Requisitos:** RF-SEAT-01..10, RNF-01, RNF-04, RNF-05

## Contexto

Bully clásico elige al nodo vivo de mayor ID, pero **no es seguro ante particiones**:
con la red partida {3} | {1,2}, el nodo 3 sigue creyéndose líder y {1,2} eligen al 2 →
dos líderes aceptando locks → sobreventa. Además Bully no garantiza que el elegido tenga
el log más reciente (un nodo 3 que estuvo caído vuelve, "abusa" y gana con un log viejo).

## Decisión

**Bully decide *quién* propone liderazgo; el quórum de mayoría decide *si* ese
liderazgo puede escribir; la intersección de quórums garantiza que no se pierden
entradas confirmadas.**

### 1. Elección (Bully real, mensajes explícitos)
Estado por nodo: `role ∈ {FOLLOWER, CANDIDATE, LEADER, READ_ONLY}`, `term` (persistido),
`leaderId`, `lastHeartbeatAt` (reloj monotónico).

1. Disparadores: arranque; 3 heartbeats perdidos (`3 × HEARTBEAT_INTERVAL_MS = 600 ms`);
   recibir `ELECTION` de un ID menor; reincorporación tras partición.
2. El nodo `i` pasa a `CANDIDATE`, envía `POST /internal/election {candidateId:i, term}`
   a todos los `j > i`.
3. Si algún `j` responde `200 {answer:"OK"}` → `i` espera `COORDINATOR` durante
   `electionTimeout` (300–600 ms, jitter); si no llega, reinicia la elección.
4. Si nadie mayor responde en `electionTimeout` → `i` propone
   `term' = max(term visto) + 1` y envía `POST /internal/coordinator {leaderId:i, term'}`
   a **todos** los peers (Bully lo envía a los menores; aquí también a los mayores
   inalcanzables, que lo rechazarán o lo ignorarán).
5. Un peer **acepta** (`200 {ack:true, lastLsn, lastTerm}`) si `term' > currentTerm`, o si
   `term' == currentTerm && leaderId == i`. Aceptar persiste `term'` (voto) antes de
   responder. Un peer con ID mayor y vivo **rechaza** y arranca su propia elección
   (comportamiento "bully").
6. **Activación con quórum (RF-SEAT-03):** `i` solo pasa a `LEADER` con
   `acks + 1 ≥ QUORUM_SIZE (2)`. Sin quórum → `READ_ONLY` y reintenta con backoff.

Todo mensaje `ELECTION`, `OK`, `COORDINATOR`, `ACK/NACK` se registra como log
estructurado `{msg:"bully", type, from, to, term}` y como evento SSE → evidencia del
criterio "Bully demostrado" (§17).

### 2. Recuperación del nuevo líder (RF-SEAT-07)
Antes de aceptar escrituras:
1. De las respuestas `ACK` toma `(lastTerm, lastLsn)` de cada peer del quórum.
2. Si algún peer tiene un log "más completo" (`lastTerm` mayor, o igual y `lastLsn` mayor),
   el líder hace `GET /internal/log?from=<miLsn+1>` a ese peer y lo aplica.
   *Por qué funciona:* toda entrada confirmada está en una mayoría; cualquier mayoría
   intersecta con ella → el quórum del nuevo líder contiene al menos una copia.
3. Trunca entradas propias no confirmadas que no estén en el log adoptado.
4. Reconstruye `seats`/`locks` desde el log; el reaper marca expirados.
5. Emite `leader_elected {leaderId, term, recoveredLsn, electionMs}`.

### 3. Heartbeats y lease del líder (RF-SEAT-02)
- Líder → `POST /internal/heartbeat {leaderId, term, commitLsn}` cada 200 ms.
- Seguidor responde `{ack, lastLsn}`; si `term` < el suyo → `409 STALE_TERM`.
- **Lease del líder:** si el líder no recibe ACK de una mayoría en `LEADER_LEASE_MS = 500`
  (< 600 ms de sospecha de los seguidores), se degrada a `READ_ONLY` *antes* de que la
  mayoría pueda elegir a otro. Es una optimización para lecturas; **la seguridad no depende
  de relojes**: un seguidor que aceptó un `term` mayor rechaza `replicate` de terms viejos,
  así que un líder obsoleto nunca puede confirmar.
- El líder expulsa de su vista a los seguidores que fallan 2 heartbeats; los sigue sondeando.

### 4. Locks: log, replicación, fencing (RF-SEAT-04/05/06)
- `POST /v1/locks` → el líder valida (asiento `AVAILABLE`, sin lock vivo, `txId` no visto),
  añade `{op:"LOCK", seatIds, txId, ttlMs, term}` a `lock_log` con `committed=false`,
  replica con `POST /internal/replicate` y **espera ACK de ≥1 seguidor** (2/3).
  Con ACK → `committed=true`, aplica, responde `201`. Sin quórum en el deadline →
  marca la entrada como abortada y responde `503 NOT_ENOUGH_REPLICAS`.
- Serialización: un único *apply loop* en el líder procesa la cola de comandos en orden
  (el mutex es lógico, en el líder, no un `UPDATE ... WHERE` de Postgres → §13.2).
  Postgres se usa como almacenamiento y como **verificación** (`CHECK`, invariantes).
- **Fencing token** = `(term << 32) | lsn` como `BIGINT`. Estrictamente creciente entre
  términos y nunca reutilizado aunque una LSN no confirmada se reasigne tras la elección.
- `confirm`/`renew`/`DELETE` exigen el `fencingToken` vigente del `txId`; si no coincide
  → `409 STALE_FENCING_TOKEN`.
- Lease del lock: `LOCK_TTL_MS=10000`. Solo el **reaper del líder** libera expirados,
  escribiendo `{op:"EXPIRE"}` en el log (replicado como cualquier otra operación).
- Idempotencia por `txId`: segundo `POST` con el mismo `txId` y mismos asientos devuelve el
  resultado registrado; con asientos distintos → `409 IDEMPOTENCY_KEY_REUSE`.
- Compensación de saga (ADR-0005): `POST /v1/locks/:txId/compensate` revierte `SOLD → AVAILABLE`
  solo con el `fencingToken` correcto; queda en el log como `{op:"COMPENSATE"}`.

### 5. Redirección y lecturas
- Escrituras en un seguidor → `307` con `Location: http://seat-lock-<leader>:<port>/...` y
  header `X-Leader-Id`. El edge y booking siguen **máximo 1 salto**.
- Lecturas (`GET /v1/events/:id/seats`) en cualquier réplica: consistencia eventual acotada,
  la respuesta incluye `X-Applied-Lsn` y `X-Replica-Lag-Ms`.

### 6. Backpressure (RF-SEAT-10)
Cola de comandos del líder con límite `LOCK_QUEUE_MAX=500`; al superarlo → `429` con
`Retry-After` calculado como `ceil(queue_len / throughput_ewma)`.

## Alternativas descartadas

| Alternativa | Razón |
|---|---|
| Bully puro | Split-brain bajo partición (ver Contexto). |
| Raft completo | Es la solución "correcta", pero el curso pide Bully; usamos de Raft solo `term`, quórum y regla de log más completo, y lo declaramos. |
| Redlock / `SELECT ... FOR UPDATE` | Sustituye el gestor distribuido (§13.2). |
| Fencing = contador en memoria | Se reinicia tras la elección → tokens repetidos. |

## Consecuencias / impacto ATAM

- (+) Seguridad ante particiones: la minoría queda `READ_ONLY` (escenario CH-02/CH-10).
- (−) Latencia: cada lock paga 1 RTT de replicación (~1–3 ms en bridge local; más con toxics).
- (−) Disponibilidad: con 2 de 3 nodos caídos no hay escrituras (CAP: elegimos C).
- (−) "Bully preempt": un nodo de ID mayor que vuelve provoca otra elección. Configurable
  con `BULLY_PREEMPT=true|false` (punto de sensibilidad; default `true` = Bully clásico).

## Notas de implementación (F2)

Precisiones que surgieron al implementar y probar; no cambian la decisión, la concretan.

1. **Estado = log aplicado.** `lock_log` + `node_meta(term, voted_for, commit_lsn)` son lo único
   persistido por réplica. Asientos y locks viven en memoria (`SeatState`) y se reconstruyen
   aplicando el log al arrancar. No se crearon las tablas `seats`/`locks` del prompt: duplicarían
   la fuente de verdad y añadirían una escritura por lock. Las invariantes se exponen en
   `GET /v1/audit/invariants`.
2. **Voto persistido por term.** Un nodo acepta como máximo un COORDINATOR por term (`voted_for`),
   lo que garantiza **un solo líder por term** (probado con 100 semillas y fallos aleatorios).
3. **Regla de commit de Raft.** Una entrada se confirma al estar en una mayoría **y** ser del term
   actual; al ganar, el líder escribe un `NOOP` de su term para confirmar lo heredado.
4. **`503 NOT_ENOUGH_REPLICAS` = resultado incierto.** En el log no se puede "abortar" una entrada
   que quizá ya está en un seguidor. El cliente reintenta con el mismo `txId` (idempotente) y, si
   el lock quedó huérfano, el reaper lo expira por TTL. Esto sustituye la frase "marca la entrada
   como abortada" del §4.
5. **Escrituras por lotes.** El líder valida cada comando contra su estado *tip* (incluye lo
   pendiente), agrega el lote en una sola escritura y lo replica en un solo AppendEntries.
6. **Defensa en profundidad comprobada por mutación.** Al quitar el chequeo de quórum de la
   elección, la seguridad se mantuvo (la regla de commit impide confirmar sin mayoría), pero el
   nodo aislado se autodeclaraba LEADER. El test "un nodo aislado nunca se declara líder" detecta
   ese caso.
7. **Heartbeat = AppendEntries vacío.** `/internal/heartbeat` y `/internal/replicate` comparten
   cuerpo y responden siempre 200, con `ack`/`reason` en el cuerpo.

**Evidencia:** `packages/seat-lock/src/domain/node.test.ts` (20 tests con clúster simulado) y
`scripts/f2-checkpoint.ts` contra Docker → `artifacts/f2/checkpoint-*.json`.
8. **Corrección F5 (exclusión mutua dentro de un lote).** Cada comando se aplica al estado *tip*
   en cuanto se planifica, bajo el mutex del log, antes de planificar el siguiente del mismo lote.
   Antes se planificaba el lote completo y luego se aplicaba: dos `LOCK` del mismo asiento recién
   liberado podían ver el asiento libre a la vez. La máquina de estados rechazaba el segundo (sin
   sobreventa), pero el cliente recibía un `201` con token nulo. Defensa en profundidad añadida:
   una escritura confirmada sin efecto responde `500` y cuenta como violación de invariante.
   Test de regresión: "asiento liberado y DOS locks en el mismo lote ⇒ exactamente uno gana".

### Revisión F10 — tamaño de las entradas del log (R-20)

Una prueba de carga creó un evento de 15 600 asientos en **una** entrada del log. El AppendEntries
(hasta 500 entradas, sin límite de bytes) superó el `bodyLimit` de Fastify (256 KB): los seguidores
respondían 413, ninguno confirmaba y el líder perdía el lease en cada término ⇒ livelock de
elecciones (13+ términos en 8 s y después indefinido, sin escrituras). Correcciones:

1. `takeEntries()` acota cada AppendEntries a 192 KB (`replicationMaxBytes`), **siempre con al menos
   una entrada** para garantizar progreso.
2. `bodyLimit` de 8 MB solo en `/internal/replicate` y `/internal/heartbeat`.
3. Máximo **5000 asientos por evento** (≈ 400 KB por entrada); 5200 ⇒ 400 VALIDATION_ERROR.

Medido tras el cambio: evento de 5000 asientos creado en 175 ms, 0 elecciones; el clúster que estaba
en livelock se estabilizó al desplegar (término fijo, `commitLsn` igual en las 3 réplicas). Tests en
`node.test.ts` ("AppendEntries acotado por bytes").

### Revisión final — lease 500 → 900 ms y sospecha 3 → 5 heartbeats (R-24)

En la regresión final, el checkpoint F5 (1000 reservas concurrentes sobre 50 asientos) falló 2 de 4
veces justo después de F4: los seguidores tardaban > 500 ms en confirmar (persisten el lote en el
Postgres compartido, saturado por booking y billing), el líder perdía el lease y quedaba ≈ 1.8–3 s en
READ_ONLY (394 prepares abortados con `NOT_ENOUGH_REPLICAS`; seguridad intacta: 50/50 vendidos,
0 violaciones). Se amplió la ventana manteniendo la invariante lease < sospecha: heartbeat 200 ms ×
**5** = 1000 ms de sospecha, lease **900 ms**.

| Medida | 500 ms / 3 | 900 ms / 5 |
|---|---|---|
| F4 → F5 (secuencia que fallaba) | 2/4 FAIL | **3/3 PASS** |
| Elección tras matar al líder (CH-01 / F2 / demo) | 1.75 s | **1.35–2.58 s** (objetivo < 5 s) |
| Escrituras tras el kill | 1.5–1.7 s | **2.06–5.19 s** (objetivo < 8 s) |
| Minoría a READ_ONLY en una partición | 0.37–0.54 s | **0.81–1.10 s** |

Es el tradeoff de S-01/S-03: detección más lenta a cambio de no degradarse ante picos de latencia.

### Revisión final — respuesta de éxito para una entrada sobrescrita (R-25, bug de corrección)

**Incidente.** En la regresión final, `pnpm invariants` (I5) encontró una reserva COMMITTED en booking
y cobrada en billing cuyo asiento estaba EXPIRED en seat-lock (evento `CH-07-1795425917708`,
tx `0f2909bd…`). El log replicado tenía el LOCK (lsn 299188, término 770) y un EXPIRE (término 771),
**sin CONFIRM**, aunque el CONFIRM había respondido 200.

**Causa.** En `drain()` el waiter de la confirmación se registraba *después* de la sección con mutex
(append al almacén). Si el líder perdía el liderazgo durante ese append — fácil en CH-07, con el
líder a 0.05 CPU —, `leaveLeadership()` ya no veía el waiter; el nodo, ahora seguidor, recibía del
nuevo líder una entrada distinta en esa LSN (su NOOP), avanzaba `commitLsn` y el waiter se resolvía
como éxito con el tx aún LOCKED. Raft exige que las peticiones cuyas entradas se sobrescriben fallen.

**Corrección.**
1. Cada petición recuerda el **término** de la entrada que espera; al confirmarse, si la LSN contiene
   una entrada de otro término, responde 503 `NOT_ENOUGH_REPLICAS` (no aplicada, reintentable).
2. Defensa en profundidad en seat-lock: un CONFIRM confirmado debe dejar el tx SOLD; si no, 503 y
   alerta de invariante.
3. Defensa en profundidad en booking: un 200 de CONFIRM solo cuenta con `state: SOLD`; otro estado es
   resultado incierto y el commit se reintenta con el mismo txId.

**Evidencia.** Test determinista en `node.test.ts` ("respuesta de una escritura sobrescrita"): append
lento del líder + partición + sanado antes de que termine; **falla sin el arreglo** (CONFIRM resuelve
con LOCKED) y pasa con él. Tras el arreglo: CH-07 4/4 PASS y auditoría completa de esos 4 eventos
(`verify-invariants --event`) **0 de 383** incoherentes. El registro del incidente se conserva sin
reparar (artefacto `artifacts/invariants/checkpoint-2026-11-23T09-26-14-664Z.json`).
