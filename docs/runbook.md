# Runbook de operación — SkyLock

Comandos para PowerShell/bash en la raíz del repo. `pnpm` = `npx pnpm@9.12.3` si no está instalado.

## 1. Arranque, parada y estado

| Acción | Comando | Esperado |
|---|---|---|
| Configurar | `cp .env.example .env` y cambiar todos los `change-me*` | — |
| Arrancar | `pnpm up` (`docker compose up -d --build --wait`) | 14 contenedores `healthy` |
| Sembrar | `pnpm seed` | `demo-panel` y `concierto-2026` con precio convergido |
| Panel | http://localhost:3000 | 6 vistas con datos reales |
| Estado global | `curl localhost:8080/v1/cluster` | líder seat-lock, pricing convergido, primario billing, booking listo |
| Topología | `curl localhost:8080/v1/topology` | contenedores, rol, alias |
| Invariantes | `pnpm invariants` | `VEREDICTO PASS` (I1–I5) |
| Parar | `pnpm down` (volúmenes intactos) | — |
| Reset total | `docker compose down -v` | **borra los datos** |

Observabilidad opcional (Prometheus + Grafana):
`docker compose -f docker-compose.yml -f docker-compose.chaos.yml --profile observability up -d`.

## 2. Señales y umbrales

| Señal | Dónde | Normal | Actuar si |
|---|---|---|---|
| Líder de seat-lock | `/v1/cluster` → `seatLock.leaderId`, `mode` | 1 líder, `WRITABLE` | `READ_ONLY` > 10 s o `leaderId: null` |
| Término (`term`) | idem | estable | sube continuamente (elecciones espurias, ver §3.4) |
| Convergencia pricing | `pricing.converged` | `true` | `false` > 5 s |
| Billing | `billing.primaryNode`, `nodes[].solo` | 1 PRIMARY + 1 PASSIVE, `solo=false` | sin PRIMARY, o `solo=true` > 1 min |
| Booking | `booking.indoubt`, `nonTerminalOlderThan30s` | 0 | > 0 durante > 1 min |
| Edge | `/v1/metrics/summary` → `circuitsOpen`, `ejected`, `retriesBudgetExhausted` | 0 | circuitos abiertos sin fallo inyectado |
| Invariantes | `invariantViolations` | 0 | **cualquier valor > 0 ⇒ incidente crítico** |

## 3. Procedimientos

### 3.1 Caída del líder de seat-lock
Automático: Bully + quórum elige otro líder (medido: 1.35–2.58 s) y las escrituras vuelven en 2.1–5.2 s.
1. Confirmar líder nuevo en `/v1/cluster`.
2. El self-heal recrea los contenedores **ausentes** y arranca los **detenidos** tras `HEAL_GRACE_MS` (15 s). Para no esperar: `docker start skylock-seatlock-N`.
3. Verificar `pnpm invariants`.

### 3.2 Failover de billing
Automático por el failover-controller (RTO medido 1.6–1.7 s): promueve el pasivo, mueve el alias
`billing` y lo pone en modo solitario.
1. `curl localhost:7500/v1/failover/state` → `lastFailover` (detección/promoción/alias).
2. El self-heal lo arranca tras 15 s (o `docker start skylock-billing-<primary|passive>`). Vuelve **PASSIVE**,
   se pone al día por WAL y el solitario termina solo.
3. Comprobar que ambos tienen la misma `fingerprint` en `/v1/replication/state`.
4. **Nunca** mover el alias a mano (§13): si el controller está caído, `docker start skylock-chaos`.

### 3.3 Transacciones in-doubt
`GET localhost:7300/v1/audit/summary` → `byState`. El recovery corre cada intervalo; para forzarlo:
`POST localhost:7300/internal/recovery/run` con `X-Chaos-Token`. Si una tx sigue en `UNKNOWN`, revisar
`GET /v1/reservations/:txId` (fases y motivo) y el estado del participante en
`seat-lock /internal/tx/:txId` y `billing /internal/tx/:txId`.

### 3.4 Elecciones espurias / líder lento (fallo gris, R-16)
Síntoma: `term` sube sin caídas, o reservas lentas con líder estable. Revisar CPU del líder
(`docker stats`) y límites (`docker inspect -f '{{.HostConfig.NanoCpus}}'`). Un líder lento **no se
depone solo**: `docker restart skylock-seatlock-N` fuerza la elección.

### 3.5 Circuito abierto en el edge
`/v1/cluster` → `edge.upstreams[].circuit`. Un circuito `open` con el timer vencido pasa a `half_open`
con la siguiente petición (una sonda). Si se abre sin fallo real, revisar la ventana en el log:
`docker logs skylock-edge | grep "circuit state changed"` (incluye `window: {events, failures, rate}`).

### 3.6 Experimento de caos que queda DIRTY
`GET localhost:8080/v1/chaos/experiments/:id` → `rollbackError`. Restaurar a mano lo que indique:
`curl -X POST localhost:8474/reset` (Toxiproxy), `DELETE /internal/faults` en el servicio, `docker start`
del contenedor, `docker update --cpus <NCPU> <contenedor>` para límites de CPU. Luego `pnpm invariants`.

### 3.7 Reservas con 503 `BACKPRESSURE` (control de admisión, R-23)
Es el comportamiento esperado por encima de la capacidad: el edge rechaza al instante lo que excede su
límite adaptativo. Ver el límite actual: `curl localhost:8080/v1/edge/upstreams` → `admission`
(`limit`, `inflight`, `ewmaMs`, `rejected`) o la tarjeta "Admisión" en el panel (Métricas). Para
desactivarlo (A/B): `ADMISSION_ENABLED=false docker compose up -d --wait edge-proxy`.

### 3.8 seat-lock lento con el uso: memoria alta y elecciones en cadena (R-26)
Síntoma: cada `skylock-seatlock-N` ocupa cientos de MB o más (`docker stats`), `term` sube bajo carga
y los logs muestran `lease lost`. Causa: el log replicado no se compacta. Procedimiento (borra los
datos activos, **hacer siempre la copia antes**):

```
docker compose exec -T postgres sh -c 'pg_dumpall -U "$POSTGRES_USER"' > artifacts/backup/skylock-$(date +%Y%m%dT%H%M%S).sql
tail -2 artifacts/backup/skylock-*.sql      # debe terminar en "PostgreSQL database cluster dump complete"
docker compose down -v && docker compose up -d --build --wait && pnpm seed
```

Restaurar una copia: `docker compose exec -T postgres psql -U "$POSTGRES_USER" -d postgres < archivo.sql`.

## 4. Verificación completa

| Qué | Comando | Duración aprox. |
|---|---|---|
| Estática + unit | `pnpm verify` | 1 min |
| Stack (checkpoints F2–F8 + caos + invariantes) | `pnpm verify:stack` | 15 min |
| Demo de exposición | `pnpm demo` | < 1 min |
| Carga | `pnpm load:reservations`, `pnpm load:reads`, `pnpm load:saturation` | 1–3 min c/u |

Todo genera artefactos JSON en `artifacts/` (un fallo deja `VEREDICTO FAIL` y código de salida ≠ 0).
