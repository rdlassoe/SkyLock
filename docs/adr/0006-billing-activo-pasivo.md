# ADR-0006 — billing: activo-pasivo con WAL síncrono, epochs y takeover de alias

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Requisitos:** RF-BILL-01..09, RNF-06

## Decisión

### 1. Roles e identidad
- `NODE_ID=1` arranca con `INITIAL_ROLE=PRIMARY`, `NODE_ID=2` con `INITIAL_ROLE=PASSIVE`.
  El rol inicial **solo** se aplica si `node_state` está vacío (primer arranque) con `epoch=1`.
- Tras cualquier reinicio con estado persistido, el nodo arranca **siempre como PASSIVE**
  (RF-BILL-08). Solo se vuelve primario por `POST /internal/promote {epoch}` con un epoch
  mayor al suyo.
- Si ambos nodos quedan PASSIVE (reinicio total), el failover-controller promueve al de
  mayor `last_lsn` (empate → menor `NODE_ID`).

### 2. Replicación síncrona por WAL (RF-BILL-01)
Toda escritura (authorize, capture, void, refund, expire) en el primario:
1. `BEGIN`; escribe filas de negocio + `replication_log(lsn, entry, epoch)`; `COMMIT` local.
2. `POST /internal/replicate {epoch, entries[]}` al peer (timeout 500 ms).
3. El pasivo valida `epoch ≥ su epoch`, aplica en orden de LSN (idempotente por LSN) y
   responde `{ackLsn}`.
4. Solo entonces el primario responde `201`. Sin ACK → `503 REPLICATION_UNAVAILABLE`
   (`retryable: true`). La fila local queda marcada `replicated=false` y el primario la
   reenvía (catch-up) antes de aceptar otra escritura.

Con `SYNC_REPLICATION=false` se responde tras el commit local (RPO > 0, medido como
`billing_replication_lag_lsn`). *Caveat honesto:* incluso en sync, el primario puede
morir tras el commit local y antes del ACK; el cliente recibió `503`/timeout y booking
reintentará con la misma `Idempotency-Key`/`txId` contra el nuevo primario, que **no**
tiene esa fila → la crea una vez. La fila huérfana del primario muerto se descarta en su
reincorporación (trunca LSN > `ackLsn` del nuevo primario). RPO=0 aplica a **lo confirmado
al cliente**.

### 3. Failover-controller (RF-BILL-02) — proceso dentro de chaos-autoscaler
Cada 500 ms consulta `billing-primary /health/ready` (vía `skylock-net`).
Tras `FAILOVER_FAILURES=3` fallos consecutivos:
1. `newEpoch = max(epoch conocido de ambos nodos) + 1`.
2. `POST billing-passive /internal/promote {epoch:newEpoch}` → el pasivo aplica WAL pendiente,
   escribe `node_state(role=PRIMARY, epoch=newEpoch)`, se marca listo.
3. Docker SDK: `network(skylock-alias-net).disconnect(primary, force)` (si aún existe) y
   `connect(passive, {Aliases:["billing"]})` (ver ADR-0002 D2).
4. Emite `billing_failover {oldPrimary, newPrimary, epoch, detectMs, promoteMs, aliasMs, totalMs}`.
`billing_failover_seconds` = desde el primer health fallido hasta alias movido + ready.
Presupuesto: 3×500 ms detección + ~300 ms promote + ~500 ms alias ≈ 2.3 s < 5 s.

### 4. Fencing por epoch — por qué no hay doble cobro (RF-BILL-03)
- Cada autorización guarda `fencing_token = epoch`.
- Un primario zombi (epoch E) que vuelve con el alias aún apuntándole (p. ej. reiniciado
  por compose) intenta replicar → el nuevo primario (E+1) responde `409 STALE_EPOCH` →
  el zombi **aborta la escritura localmente**, responde `409 STALE_EPOCH` al cliente y se
  auto-degrada a PASSIVE. `billing_double_charge_prevented_total++`.
- **La replicación síncrona es también el mecanismo de fencing.** En modo async el zombi
  podría aceptar escrituras → riesgo de doble cobro (R-04). Por eso el tradeoff #2 no es
  solo RPO vs latencia, sino **seguridad vs latencia**.
- Defensa en profundidad: `authorizations.tx_id UNIQUE`, `transactions.auth_id UNIQUE`.
  Una segunda captura del mismo `authId` devuelve `200` con el mismo recibo (RF-BILL-04).

### 5. Recibos (RF-BILL-06)
`payload` canónico (JSON con claves ordenadas: txId, authId, amountCents, epoch, issuedAt,
receiptNo) → `sha256` → `receiptNo = base32(hash)[0..12]`. `GET /verify` recalcula el hash.

### 6. Holds (RF-BILL-05)
Reaper en el primario cada 1 s: `HELD` con `expires_at < now` → `VOIDED` (replicado como
entrada WAL), `billing_expired_holds_total++`.

## Alternativas descartadas

| Alternativa | Razón |
|---|---|
| Replicación lógica de Postgres | Escondería el protocolo y el fencing (§13). |
| Failover por health check en el propio pasivo (auto-promoción) | Dos jueces distintos → riesgo de doble primario bajo partición primario↔pasivo. Un único controller decide; el epoch fencing cubre el caso de controller equivocado. |
| Alias dentro de `skylock-net` | Ver ADR-0002 D2. |

## Riesgo residual
El controller es un juez único (SPOF de *failover*, no de servicio): si muere, billing sigue
funcionando pero sin failover automático. Documentado como R-06.

## Notas de implementación (F4) — incluye una decisión nueva

### Decisión nueva: modo solitario decidido por el juez único
Con replicación síncrona estricta, **tras un failover el nuevo primario no podía cobrar**: su
peer (el primario caído) no puede dar ACK. Un test lo detectó al implementar. Resolución:

- `promote(epoch)` deja al nuevo primario en **modo solitario** (`solo=true`): confirma
  localmente porque el epoch mayor ya cerca al peer.
- El controller puede declarar caído al pasivo (`POST /internal/solo` con el epoch vigente)
  tras `FAILOVER_FAILURES` sondas fallidas, y el primario sigue cobrando.
- El modo solitario **termina solo** cuando el peer vuelve y confirma todo el WAL.
- **El fencing no se debilita:** un zombi necesita el ACK del nodo de epoch mayor y lo recibe
  como `STALE_EPOCH`.
- **Coste (tradeoff T2 revisado):** mientras dura el modo solitario, RPO > 0. Si el único
  primario también muere antes de que el peer se ponga al día, se pierde lo escrito en
  solitario. RPO = 0 aplica a lo confirmado mientras ambos nodos estaban vivos.

### Hallazgo transversal: un `connect` TCP colgado ignoraba el timeout
La primera corrida del checkpoint midió un **RTO de 10.6 s** y dejó 8 cobros sin completar.
Diagnóstico con instrumentación del tick del controller:

- La sonda tardaba 10.5 s con un timeout pedido de 300 ms.
- Al detener un contenedor, su IP deja de responder (SYN sin respuesta) y undici esperaba su
  `connectTimeout` por defecto (10 s) sin respetar el `AbortSignal` durante el connect.
- Además, `getaddrinfo` de un nombre ya inexistente tarda ~2.6 s y no se puede abortar.

Corrección:
- En `shared/HttpClient`, que afecta a **todos** los servicios: `connect.timeout = 1 s` y una
  carrera garantizada que rechaza siempre en el plazo pedido (§5.5). Lo cubren tests con un
  peer que acepta y no responde y con una IP no enrutable.
- En el controller: resolución con c-ares (`dns.Resolver`) con 250 ms de timeout.

Resultado: **RTO 10.6 s → 2.1–2.2 s**, 200/200 cobros.

### Otras precisiones
1. **WAL como fuente de verdad.** `replication_log` + `node_state` persistidos; el ledger
   (autorizaciones, transacciones, recibos) se reconstruye aplicándolo. Defensa en profundidad:
   índice único sobre el `txId` de las entradas `AUTHORIZE` del WAL.
2. **Mecanismo del zombi observado en Docker.** Al despertar, el heartbeat del zombi suele
   llegar antes que la petición de cobro, recibe `STALE_EPOCH` y degrada al nodo. El cobro
   recibe `409 NOT_PRIMARY` en vez de `409 STALE_EPOCH`. Ambos caminos son fencing por epoch
   (el log lo registra); el caso `STALE_EPOCH` directo lo cubre un test de dominio.
3. **Un nodo reiniciado arranca PASSIVE** aunque su `INITIAL_ROLE` sea PRIMARY
   (comprobado en Docker), y el controller lo saca de la red de alias si `docker start` lo
   reconecta.

**Evidencia:** `packages/billing/src/domain/billing.test.ts` (16),
`packages/chaos-autoscaler/src/failover.test.ts` (6), `packages/shared/src/http-client.test.ts` (3),
`scripts/f4-checkpoint.ts` → `artifacts/f4/`.
