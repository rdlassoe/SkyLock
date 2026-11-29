# SkyLock — Sistema distribuido de reservas en tiempo real

[![CI](https://github.com/rdlassoe/SkyLock/actions/workflows/ci.yml/badge.svg)](https://github.com/rdlassoe/SkyLock/actions/workflows/ci.yml)

Plataforma de laboratorio que demuestra, con pruebas y experimentos de caos medibles,
exclusión mutua distribuida (Bully + quórum), gossip, 2PC con recovery y replicación
activo-pasivo con failover de alias Docker. Evaluación arquitectónica con ATAM.

## Inicio rápido

En Windows basta con doble clic en **`start.bat`**: inicia Docker Desktop si hace falta, crea `.env`
desde `.env.example`, instala dependencias, levanta el stack, siembra los eventos y abre el panel.
`start.bat demo` además ejecuta la demo narrada; `start.bat stop` detiene el stack.

Manualmente:

```bash
cp .env.example .env                 # y cambia todos los change-me*
npx pnpm@9.12.3 install
npx pnpm@9.12.3 run up               # docker compose up -d --build --wait → 14 contenedores healthy
npx pnpm@9.12.3 run seed             # eventos demo-panel y concierto-2026
npx pnpm@9.12.3 run demo             # guion de exposición: contención, kill del líder, failover, invariantes
# Panel: http://localhost:3000 · API: http://localhost:8080
```

| Comando | Qué hace |
|---|---|
| `pnpm verify` | lint + prettier + typecheck + tests unitarios + `compose config` + OpenAPI |
| `pnpm verify:stack` | checkpoints F2–F8 + caos CH-01..CH-10 + invariantes contra el stack real (falla si algo falla) |
| `pnpm chaos:all` / `pnpm chaos:run CH-04` | experimentos de caos con aserciones, rollback y artefacto |
| `pnpm invariants` | los 5 invariantes globales (§11) |
| `pnpm load:reservations` / `load:reads` / `load:saturation` | k6 dentro de la red Docker (RNF-02/03, curva) |

Operación: [docs/runbook.md](docs/runbook.md) · Exposición: [docs/demo-script.md](docs/demo-script.md) ·
**ATAM**: [docs/atam/05-atam-report.md](docs/atam/05-atam-report.md).

## Estado: **F0–F10 completas** ✅

| RNF | Objetivo | Medido (artefactos en `artifacts/`) | |
|---|---|---|---|
| RNF-01 Corrección | 0 sobreventa, 0 doble cobro | 1000 compradores / 50 asientos ⇒ 50 vendidos; 0 dobles cobros; invariantes 5/5 tras corregir R-25 (cobro sin asiento bajo fallo gris) | ✅ |
| RNF-02 Rendimiento | p95 < 400 ms, p99 < 800 ms a 200 RPS | en régimen **p95 222–263 ms, p99 282–363 ms**; primer minuto en frío p95 362–866 ms | ✅ en régimen · ✗ en frío |
| RNF-03 Lecturas | ≥ 500 RPS sin 5xx | **499 RPS, 0 × 5xx**, p95 17 ms | ✅ |
| RNF-04 Disponibilidad seat-lock | elección < 5 s, escrituras < 8 s | **1.35–2.58 s** / **2.06–5.19 s** (lease 900 ms, R-24) | ✅ |
| RNF-05 Durabilidad | 0 COMMITTED perdidos ante kill -9 | 20/20 tx resueltas tras matar al coordinador; 0 locks confirmados perdidos | ✅ |
| RNF-06 Failover billing | RTO < 5 s, RPO 0, 0 dobles cobros | **RTO 1.6–2.2 s**, RPO 0, 0 dobles cobros; reservas de vuelta en 1.7–6.1 s | ✅ |
| RNF-07 Gossip | < 3 s con 1 réplica caída | **264–838 ms** | ✅ |
| RNF-08 Borde | ≥ 95 % éxito, amp < 1.5× con 30 % de errores | **96.3–99.0 %**, **1.36–1.44×** | ✅ |
| RNF-09 Observabilidad | traceId en todo; reserva reconstruible | traceparent en cada salto; cascada 2PC en el panel | ✅ |
| RNF-10 Reproducibilidad | up + seed + demo < 5 min | demo ≈ 10 s; `pnpm verify:stack` automatiza todo | ✅ máquina limpia verificada en CI (GitHub Actions: stack desde cero + demo + invariantes PASS) |
| RNF-11 Mantenibilidad | `pnpm verify` verde | verde (lint, tipos estrictos, 176 tests); cobertura **dominio 87–96 %**, total 53.8 % | ✅ dominio · total < 80 % (infraestructura validada con checkpoints) |
| RNF-12 Seguridad básica | sin secretos, rate limit, token de caos, Zod | ✅ (`.env` fuera del repo; 429 con Retry-After; 401/403 en caos) | ✅ |

## ATAM v2 — cierre del ciclo (2026-11-28) ✅

Segunda iteración del ATAM: cada riesgo abierto se midió, se atacó y se volvió a medir
([informe §8](docs/atam/05-atam-report.md), [ADR-0010](docs/adr/0010-control-admision-fallo-gris.md)).

| Mejora | Resultado medido |
|---|---|
| **Control de admisión adaptativo** en el edge (R-23): AIMD guiado por latencia, 503 + `Retry-After` inmediato con la configuración entregada, **0 errores en todos los escalones** hasta 300 RPS y recuperación en ≈ 1 s; sin control, > 2000 errores ya a 200 RPS. Los clientes (demo y panel) reintentan el 503 con la misma Idempotency-Key |
| **R-27 (nuevo, corregido): escritura ambigua del WAL de billing** | bajo sobrecarga billing quedaba bloqueado tras un failover; ahora realinea su log con lo persistido (2 tests que fallan sin el arreglo) |
| **CH-11 — fallo gris del líder** (R-16) | 3/3 FAIL de disponibilidad (éxito 83.5–87.8 %, p95 ×8); el líder lento **no se reemplaza**; seguridad intacta. Riesgo abierto, ahora medido |
| **R-26 (nuevo): log de seat-lock sin compactar** | tras ~300 000 entradas, ~1 GB por réplica y elecciones en cadena bajo carga. Mitigación operativa: backup + reinicio (runbook) |
| **CI en GitHub Actions** | `pnpm verify` + cobertura + stack completo con demo e invariantes en cada push |
| **Cobertura medida** | dominio 87–96 % de líneas (umbral 85 % en CI); total 53.8 % |
| **Panel** | interfaz interactiva: simulador de competencia, diagrama vivo del clúster, gráficas con objetivos, límite de admisión en Métricas |

`pnpm chaos:run CH-11` reproduce el fallo gris; `ADMISSION_ENABLED=false` desactiva el control de
admisión para repetir el A/B.

## Fase 10 — Carga y endurecimiento ✅

k6 (`tests/load/k6/`) dentro de la red Docker, contra el edge real. Hallazgos y correcciones, todos
medidos antes/después ([03-analysis](docs/atam/03-analysis.md), [ADR-0009](docs/adr/0009-transporte-dns-cierre.md)):

| Hallazgo | Antes | Después |
|---|---|---|
| Evento de 15 600 asientos ⇒ entrada de log > bodyLimit ⇒ 413 ⇒ **livelock de elecciones** | 13+ términos en 8 s, después indefinido | lotes por bytes + tope 5000 asientos: 0 elecciones |
| Caché DNS de c-ares (TTL 600 s) ⇒ IP vieja tras recrear contenedores | booking "sin líder" indefinidamente | ve al nuevo líder en ≈ 4 s |
| Arranque en frío ⇒ 504 ⇒ circuito abierto | 12.3 % de fallos | 0.03 % (pool pre-calentado) |
| Log de fases con `synchronous_commit=off` (A/B) | p95 236 ms | 263 ms ⇒ **sin ganancia: rechazado** |
| Saturación (escalones) | sano a 100 RPS; ≈ 200 RPS es el codo; a 300 RPS colapsa (R-23) | ATAM v2: control de admisión ⇒ a 300 RPS sin colapso y recuperación inmediata (ver abajo) |
| Circuito abierto 5 s tras un corte breve (regresión final) | CH-04: escrituras en 8.3 s | `CB_OPEN_MS` 2500: 2.5–5.4 s |
| Umbral del breaker en 50 % = fallo parcial de CH-06 | CH-06: 66 % de éxito | tasa 0.7: 100 % (CH-09 sigue abriendo) |
| Lease 500 ms perdido bajo ráfaga (R-24) | F4→F5: 2/4 FAIL | lease 900 ms: 3/3 PASS; elección 2.05–2.45 s |

### Bug de corrección encontrado en la regresión final (R-25)

`pnpm invariants` detectó **1 reserva COMMITTED y cobrada con el asiento EXPIRED**: seat-lock había
respondido 200 a un CONFIRM cuya entrada sobrescribió un líder nuevo (carrera al perder el
liderazgo con el líder estrangulado de CH-07). Corregido (respuesta ligada al término de su entrada +
verificación SOLD en seat-lock y booking), con un test determinista que **falla sin el arreglo**.
Después: CH-07 4/4 y **0 de 383** incoherencias en auditoría completa. Detalle en
[ADR-0003](docs/adr/0003-seatlock-bully-quorum.md) (revisión final).

## Fase 9 — ATAM, demo y operación ✅

[docs/atam/](docs/atam/): árbol de utilidad, **24 escenarios**, análisis (sensibilidad, 9 tradeoffs,
riesgos R-01..R-27, no-riesgos, tácticas SEI), matriz de tradeoffs, informe y
[matriz de evidencia](docs/atam/06-evidence/README.md). `pnpm seed`, `pnpm demo`, `pnpm invariants`,
runbook y guion de 5 minutos. F9 cerró **R-15** (el circuito de booking abría por azar: volumen mínimo
20 ⇒ 50; simulación 6.4 % ⇒ 0.29 % de aperturas falsas) y el cierre de 5 s por SSE abiertos.

## Fase 8 — Panel de operaciones ✅

React + Vite + Tailwind en http://localhost:3000, **6 vistas con datos reales** (sin mocks):
mapa de asientos en vivo (SSE) con reserva de usuario demo, ticker de precios, cascada 2PC de una
reserva, topología/clúster, panel de caos (lanza escenarios y muestra timeline y veredicto) y
métricas. `pnpm checkpoint:f8`: todos los endpoints vía nginx, 20/20 reservas, el evento
`seat_sold` llega al panel **48–72 ms antes** que la respuesta 201, 0 perdidos.

## Fase 7 — Caos y auto-recuperación ✅

`chaos-autoscaler` con 10 escenarios (CH-01..CH-10), aserciones declarativas, rollback garantizado y
verificado, artefacto JSON por experimento, self-heal por reconciliación y failover-controller.
**10/10 PASS**. Hallazgos (ADR-0007, ADR-0009): DNS bloqueante tras matar un contenedor, rollback de
CPU ineficaz, readiness sin histéresis, métrica de recuperación optimista.

## Fase 6 — Edge resiliente ✅

p2c, retries con jitter y **retry budget 0.5**, circuit breaker (conteo ∧ tasa ∧ volumen),
outlier ejection, rate limit por usuario/IP, caché stale de precios, agregador SSE (ADR-0008).
RNF-08: **96.3–99.0 %** de éxito con 30 % de errores y **1.36–1.44×** de amplificación; con
budget 0.1 (valor del prompt) el éxito cae a 79–83 %.

## Fase 5 — booking (2PC) ✅

| Checkpoint F5 (`npx pnpm@9.12.3 run checkpoint:f5`, stack real, 4 corridas seguidas en verde) | Medido |
|---|---|
| 1000 reservas concurrentes / 50 asientos | **50 COMMITTED, 950 × 409**; p50 2.5–3.2 s, p95 4.1–5.0 s bajo contención 20:1 |
| Auditoría cruzada seat-lock ↔ billing ↔ booking | 50 SOLD (todos de COMMITTED, mismo fencing token), COMMITTED ⇔ CAPTURED, 0 holds colgados, 0 violaciones |
| Billing 500 en prepare | ABORTED, asiento libre, 0 cobros |
| Capture 503 en commit | 202 COMMITTING → el recovery completa → 201 COMMITTED |
| Lease del asiento vencido antes del commit | saga: COMPENSATED, asiento libre, cobro REFUNDED |
| `docker kill` del coordinador con 20 tx en PREPARING | 20/20 terminan coherentes (abort presunto), 0 in-doubt |

El checkpoint destapó y corrigió **un bug de exclusión mutua en seat-lock** (lotes), el **throughput de
billing** (group commit), una **tx atascada** por un 400 tratado como transitorio, un endpoint O(n) que
saturaba billing y un fallo del failover-controller al recrear ambos nodos.
Detalle en [ADR-0005](docs/adr/0005-booking-2pc-saga.md).

## Fase 4 — billing activo-pasivo ✅

| Checkpoint F4 (`npx pnpm@9.12.3 run checkpoint:f4`, stack real, 3 corridas) | Medido |
|---|---|
| `docker stop` del primario durante una ráfaga de 200 cobros → RTO del controller | **2.1–2.2 s** (objetivo < 5 s) |
| Hueco visto por el cliente | ≈ 0.5 s; **200/200** cobros completados |
| Cobros confirmados perdidos (RPO) · dobles cobros | **0 · 0**; Σ capturado = Σ transacciones = Σ recibos |
| Alias `billing` resuelto desde dentro de la red (booking) | solo la IP del nuevo primario |
| Viejo primario vuelve | PASSIVE, mismo fingerprint de ledger, fuera de la red de alias |
| Primario zombi (`docker pause`/`unpause`) | cercado por epoch: 409, el cobro no existe en el primario real |

Hallazgos de F4 (ver [ADR-0006](docs/adr/0006-billing-activo-pasivo.md)): **modo solitario** tras el
failover (sin él, el nuevo primario no podía cobrar) y **timeout de connect** del cliente HTTP
(con el default de undici el RTO era 10.6 s).

## Fase 3 — pricing (gossip) ✅

| Checkpoint F3 (`npx pnpm@9.12.3 run checkpoint:f3`, stack real, 3 corridas) | Medido |
|---|---|
| Rebase en pricing-1 → digest idéntico en las 3 réplicas | **93–535 ms** (objetivo < 3 s) |
| Ocupación real de seat-lock (10/20 asientos) en el precio | 11 250 en las 3 réplicas |
| 15 incrementos de demanda repartidos en 3 réplicas | demanda 15, precio 13 500 en todas; 5/5 reintentos idempotentes |
| `kill` de pricing-3 → convergencia de 1 y 2 | **289–773 ms** (RNF-07: < 3 s con una caída) |
| pricing-3 vuelve | snapshot + gossip: base y demanda al día |
| Partición de pricing-3 | sirve `stale:true`; al sanar gana la escritura más nueva (LWW) en ≤ 306 ms |
| Difusión (10 000 simulaciones, N=3, fanout 2, 20 % pérdida) | P(≤ 6 rondas) ≥ 0.99 |

Detalle en [ADR-0004](docs/adr/0004-pricing-gossip-lww.md) y sus notas de implementación.

## Fase 2 — seat-lock ✅

| Checkpoint F2 (`npx pnpm@9.12.3 run checkpoint:f2`, stack real) | Medido |
|---|---|
| 500 peticiones concurrentes por el mismo asiento | **1** concedido, **499** `409 SEAT_TAKEN` |
| `docker kill` del líder → nuevo líder acordado | **1.5–1.7 s** (5 corridas; objetivo < 5 s) |
| Escrituras recuperadas tras el kill | **≈1.7 s** (objetivo < 8 s) |
| Lock confirmado tras la elección | mismo `fencingToken`, sigue `LOCKED` |
| Partición Toxiproxy {líder} \| {resto} | minoría `READ_ONLY` + `503`; mayoría elige y escribe; al sanar, líder único |
| Invariantes (3 réplicas) | **0** violaciones |

Bully con quórum, log replicado (AppendEntries), leases, fencing `(term<<32)|lsn`, reaper,
backpressure y 307 al líder: ver [ADR-0003](docs/adr/0003-seatlock-bully-quorum.md) y sus notas de implementación.

## Fase 1 — Esqueleto ✅ (14 contenedores `healthy`)

```bash
cp .env.example .env
npx pnpm@9.12.3 install
npx pnpm@9.12.3 run verify          # lint + prettier + typecheck + 136 tests + compose + OpenAPI
docker compose up -d --build --wait # 14 contenedores healthy
# Panel: http://localhost:3000 · Edge: http://localhost:8080/v1/meta
```

| Paquete | F1 entrega |
|---|---|
| `packages/shared` | problem+json, request-id/correlación/traceparent W3C, deadline (`X-Deadline-Ms` → 504), idempotencia (memoria + Postgres), backoff full-jitter + retry, métricas Prometheus, health live/ready/startup, SSE `/internal/stream`, fault injection con TTL, cliente HTTP con timeout ≤ deadline, migraciones, graceful shutdown, reloj y RNG inyectables |
| 6 servicios | `/health/*`, `/metrics` (mínimas + dominio en 0), `/v1/meta`, config Zod fail-fast, su propia BD (`idempotency` migrada), Dockerfile multi-stage no-root |
| `chaos-autoscaler` | `/v1/topology` real vía Docker SDK (roles consultados a `/v1/meta`, alias móviles) |
| `edge-proxy` | proxy `/v1/chaos/*` y `/v1/topology` |
| `apps/frontend` | panel React con la topología real (nginx no-root) |



## Fase 0 — Diseño

| Entregable F0 | Ubicación |
|---|---|
| ADRs | [docs/adr/](docs/adr/) — 0001 stack · 0002 topología/datos/redes · 0003 seat-lock · 0004 pricing · 0005 booking · 0006 billing · 0007 caos · 0008 edge (F6) · 0009 transporte (F7–F10) |
| Diagramas Mermaid | [docs/diagrams/](docs/diagrams/) — arquitectura, secuencia de reserva, estados 2PC, elección Bully |
| Contratos OpenAPI 3.1 | [docs/openapi/](docs/openapi/) — `common` + edge, seat-lock, pricing, booking, billing, chaos |
| Compose | [docker-compose.yml](docker-compose.yml), [docker-compose.chaos.yml](docker-compose.chaos.yml), [.env.example](.env.example) |
| Infra | [infra/](infra/) — init de Postgres (9 bases, 4 roles), Toxiproxy (21 proxies dirigidos), Prometheus, Grafana |
| Borrador ATAM | [docs/atam/00-borrador-sensibilidad-tradeoffs.md](docs/atam/00-borrador-sensibilidad-tradeoffs.md) |

## Desviaciones del prompt maestro (todas justificadas en ADRs)

1. **Una base por nodo**, no por servicio (ADR-0002 D1) — con bases compartidas el log
   replicado, el gossip y el WAL de billing serían decorativos (§13.2/13.3).
2. **Red secundaria `skylock-alias-net`** para los alias móviles (ADR-0002 D2) — mover un
   alias en la red principal desconectaría al nodo recién promovido.
3. **Toxiproxy por enlace dirigido** (ADR-0007) — un proxy por nodo no produce particiones reales.
4. **CH-06** usa `reset_peer` con toxicidad 0.5 (Toxiproxy no tiene *packet loss*);
   **CH-07** limita CPU vía Docker SDK (sin `stress-ng` en la imagen) (ADR-0007 §2).
5. **Demanda de pricing por origen** para no perder incrementos con LWW (ADR-0004).
6. Imagen `ghcr.io/shopify/toxiproxy:2.9.0` (la 2.9.0 no está en Docker Hub) (ADR-0001).
7. **Retry budget 0.5** en vez de 0.1: con 0.1 RNF-08 es inalcanzable (79–83 %, ADR-0008 §1).
8. **Máximo 5000 asientos por evento**: acota una entrada del log replicado (R-20).

## Validar F0

```bash
docker compose config --quiet && echo "compose OK"
docker compose -f docker-compose.yml -f docker-compose.chaos.yml --profile observability --profile chaos config --quiet && echo "compose+chaos OK"
npx pnpm@9.12.3 run openapi:lint
```
