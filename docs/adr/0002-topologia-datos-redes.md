# ADR-0002 — Topología de despliegue, aislamiento de datos y redes

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Relacionados:** ADR-0003, ADR-0006, ADR-0007

## Contexto

El prompt fija una base por servicio (`db_seatlock`, `db_booking`, `db_billing`,
`db_pricing`), una red `skylock-net` y alias rotativos (`seat-lock-leader`, `billing`).
Al diseñar la replicación aparecen tres problemas que, si se implementan literalmente,
**violarían las reglas anti-trampa (§13)**:

1. Si las 3 réplicas de seat-lock comparten `db_seatlock`, la base compartida pasa a ser
   el mutex real y el log replicado se vuelve decorativo (§13.2).
2. Si las 3 réplicas de pricing comparten `db_pricing`, el gossip es decorativo (§13.3).
3. Si billing primario y pasivo comparten `db_billing`, la "replicación síncrona por WAL"
   no replica nada: ambos ven los mismos datos y el RPO=0 es trivial (falso).

Y un cuarto, de red:

4. Docker solo permite añadir un alias a un contenedor **al conectarlo** a una red
   (`network.connect` con `Aliases`). Mover el alias dentro de `skylock-net` obligaría
   a desconectar al nuevo líder/primario de la red principal → cortaría sus heartbeats
   y replicación justo después de ser elegido (fallo autoinducido).

## Decisión

### D1 — Almacenamiento por nodo, no por servicio
Una sola instancia `postgres` (contenedor `skylock-postgres`) con **una base por nodo**
y **un rol por servicio** con `CONNECT` solo a sus bases:

| Servicio | Bases | Rol |
|---|---|---|
| seat-lock | `db_seatlock_1`, `db_seatlock_2`, `db_seatlock_3` | `svc_seatlock` |
| pricing | `db_pricing_1`, `db_pricing_2`, `db_pricing_3` | `svc_pricing` |
| booking | `db_booking` | `svc_booking` |
| billing | `db_billing_1` (primary), `db_billing_2` (passive) | `svc_billing` |

`REVOKE CONNECT ... FROM PUBLIC` en todas. Un servicio que intente abrir la base de otro
falla con `permission denied` → §13.10 se verifica con un test de integración.
Cada nodo solo conoce su propio `DATABASE_URL`; la única forma de ver el estado de un
peer es su API.

*Por qué una sola instancia Postgres:* RNF-10 (8 GB RAM). Nueve instancias costarían
≈ 1 GB extra. El precio: Postgres es un punto único de fallo **compartido** (ver riesgo
R-01 del borrador ATAM); por eso `postgres` está fuera de la allowlist de caos
(RF-CHAOS-04) y se documenta como límite del laboratorio, no como propiedad del diseño.

### D2 — Dos redes: `skylock-net` (datos) y `skylock-alias-net` (enrutamiento)
- `skylock-net`: todos los contenedores; tráfico normal y entre réplicas.
- `skylock-alias-net`: solo `edge-proxy`, `booking`, `chaos-autoscaler`, y los
  contenedores que **en ese momento** poseen un alias móvil.
  - `billing-primary` arranca conectado con alias `billing`.
  - Ningún seat-lock arranca en esta red: el reconciliador del chaos-autoscaler conecta
    al líder **efectivamente elegido** (leído de `/v1/cluster/state`) con alias
    `seat-lock-leader`. Así el alias nunca decide el liderazgo (§13.1); solo lo refleja.
- Mover un alias = `disconnect(old, alias-net)` + `connect(new, alias-net, {Aliases})`.
  Como solo toca la red secundaria, **el nuevo líder/primario no pierde conectividad**
  en `skylock-net`.

*Impacto ATAM:* +Disponibilidad (el takeover no corta al promovido), −Simplicidad
(una red más). Ventana de inconsistencia DNS: el resolver embebido de Docker no cachea,
pero los pools keep-alive de undici sí mantienen sockets al nodo viejo → los clientes
deben cerrar el pool ante `409 NOT_PRIMARY` / `STALE_EPOCH` / `307`.

### D3 — Puertos de contenedor
Cada réplica escucha en el **mismo puerto que expone en el host** (seat-lock-2 → 7002),
excepto billing: ambos nodos escuchan en **7400** dentro del contenedor (7401/7402 en el
host) para que `http://billing:7400` funcione sin importar quién tenga el alias.

### D4 — Política de reinicio
Las réplicas de servicios (`seat-lock-*`, `pricing-*`, `billing-*`, `booking`) usan
`restart: "no"`. El reinicio automático es responsabilidad del self-heal del
chaos-autoscaler (RF-CHAOS-02); si Docker los reiniciara solo, CH-01/CH-04/CH-08 no
podrían atribuir la recuperación al sistema. `postgres`, `toxiproxy`, `chaos-autoscaler`,
`edge-proxy` y `frontend` usan `restart: unless-stopped`.

### D5 — Healthcheck de Docker = `/health/startup`
- `live`: proceso vivo (nunca dependencias).
- `startup`: config validada + migraciones aplicadas + listener abierto.
- `ready`: dependencias críticas (quórum, primario, etc.).
El `HEALTHCHECK` usa `startup` para que `docker compose ps` muestre `healthy` aunque un
nodo esté legítimamente `READ_ONLY` o `PASSIVE`. El edge usa `ready` para balanceo.

### D6 — Volúmenes
`pgdata` (Postgres), `seatlock-logs` montado en `/data` (cada nodo escribe en
`/data/node-${NODE_ID}/`), `billing-wal` montado en `/data` (`/data/node-${NODE_ID}/`).
Los ficheros son espejo append-only para auditoría; la fuente de verdad durable es la
base del nodo.

## Alternativas descartadas

| Alternativa | Por qué no |
|---|---|
| Base compartida por servicio (literal del prompt) | Convierte la BD en el mecanismo de coordinación (§13.2/13.3); RPO de billing no demostrable. |
| Una instancia Postgres por nodo (9) | ~1 GB RAM extra; viola RNF-10 en la máquina objetivo. |
| SQLite embebido por nodo | Viable, pero perderíamos `BIGSERIAL`, `JSONB` y un único motor para inspección/auditoría. |
| Mover alias dentro de `skylock-net` | Corta la conectividad del nodo promovido (ver Contexto §4). |

## Consecuencias

- Los esquemas SQL del prompt se mantienen; solo cambia **dónde** viven (una copia por nodo).
- `scripts/verify-invariants.ts` debe consultar las APIs de auditoría (no las bases) para
  no romper §13.10; un modo `--db` de solo lectura queda para diagnóstico fuera del sistema.
