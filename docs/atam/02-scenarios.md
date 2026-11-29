# ATAM 02 — Escenarios de calidad (24)

Formato SEI de 6 partes. La **medida de respuesta** es el objetivo; el valor observado y el
artefacto que lo prueba están en [`06-evidence/README.md`](06-evidence/README.md).

## 1. Corrección / Consistencia

| ID | Fuente | Estímulo | Ambiente | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-01 | 1000 compradores | Reservan a la vez los mismos 50 asientos (20 por asiento) | Operación normal, 3 réplicas seat-lock | seat-lock + booking | Exactamente un ganador por asiento; el resto recibe 409 | 50 COMMITTED, 950 × 409, **0 sobreventa**, 0 violaciones de invariantes |
| QA-02 | billing | Responde 500 a `prepare` | Reserva en curso | booking (2PC) | El coordinador decide ABORT y revierte a los participantes que sí prepararon | Tx ABORTED, asiento libre, **0 cobros** |
| QA-03 | Orquestador de caos | Pausa (`docker pause`) el primario de billing y lo reanuda tras el failover | Ráfaga de cobros | billing + failover-controller | El zombi no puede confirmar cobros (epoch fencing) | Cobro del zombi rechazado (409), **0 dobles cobros**, Σ capturado = Σ recibos |
| QA-04 | Operador | Cambia el precio base (rebase) con una réplica de pricing caída | Operación normal | pricing (gossip) | Las réplicas vivas convergen; la caída se pone al día al volver | Convergencia **< 3 s**; LWW no pisa el dato más nuevo al sanar |

## 2. Disponibilidad

| ID | Fuente | Estímulo | Ambiente | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-05 | Orquestador de caos | `docker kill` del líder de seat-lock | Ráfaga de reservas (15 rps) | seat-lock (Bully + quórum) | Nueva elección y el sistema sigue aceptando reservas | Elección **< 5 s**, escrituras **< 8 s**, 0 locks confirmados perdidos |
| QA-06 | Orquestador de caos | `docker stop` del primario de billing | Ráfaga de 200 cobros | billing + controller | Promoción del pasivo y movimiento del alias `billing` | RTO **< 5 s**, RPO = 0, 0 dobles cobros, 200/200 cobros completados |
| QA-07 | Red (Toxiproxy) | Partición 1 \| 2 de seat-lock (split-brain) | Operación normal | seat-lock | La minoría pasa a READ_ONLY; la mayoría elige líder; al sanar, un solo líder | **≤ 1 líder** a la vez; minoría READ_ONLY < 5 s; 0 violaciones |
| QA-08 | Orquestador de caos | `docker rm -f` de un seguidor de seat-lock | Operación normal | self-heal + seat-lock | El reconciliador recrea el contenedor desde la plantilla y se reincorpora | Recreado **< 15 s**, reincorporado < 30 s con el mismo líder |

## 3. Rendimiento

| ID | Fuente | Estímulo | Ambiente | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-09 | k6 (modelo abierto) | 200 reservas/s de asientos distintos durante 60 s | Operación normal, 3 réplicas | edge → booking → seat-lock + billing | Todas confirmadas | **p95 < 400 ms, p99 < 800 ms** (RNF-02) |
| QA-10 | k6 | 500 lecturas/s (`/seats` 50 %, `/pricing` 50 %) durante 60 s | Operación normal | edge + réplicas de lectura | Servidas desde seguidores/réplicas | **0 respuestas 5xx**, p95 < 300 ms (RNF-03) |
| QA-11 | 1000 compradores | 20 compradores por asiento (QA-01) | Contención extrema | seat-lock (lotes) + booking | Se resuelve la contención sin abortos por timeout | Latencia medida (p50/p95) y **0 abortos por timeout** |
| QA-12 | k6 | Escalones 50→400 RPS de reservas | Operación normal | Todo el camino de escritura | La latencia crece de forma acotada; sin colapso ni errores masivos tras el codo | Codo identificado; tasa de error y p95 por escalón |

## 4. Resiliencia del borde

| ID | Fuente | Estímulo | Ambiente | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-13 | Fault injection | 30 % de 503 en `POST /v1/reservations` de booking | Ráfaga de 300 reservas | edge (retries + budget) | Reintentos con jitter enmascaran los fallos | Éxito del usuario **≥ 95 %**, amplificación **< 1.5×** (RNF-08) |
| QA-14 | Fault injection | 100 % de 500 en booking (tormenta) | Ráfaga de reservas | edge (budget + CB) | El circuito abre y el budget corta los reintentos | Amplificación **< 1.5×**; circuito abierto; recuperación tras retirar el fallo |
| QA-15 | Toxiproxy | 2 s de latencia en edge → pricing | Lecturas de precio + reservas | edge (timeout + caché stale + CB) | Se sirve el último precio conocido marcado `stale` | Lecturas 100 % 200, **p95 < 1 s**, reservas ≥ 95 % |
| QA-16 | Toxiproxy | `reset_peer` en el 50 % de las conexiones del edge | Lecturas + reservas | edge (retries) | Reintento transparente | Lecturas ≥ 95 %, reservas ≥ 90 %, booking sigue listo |

## 5. Testabilidad / Observabilidad

| ID | Fuente | Estímulo | Ambiente | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-17 | Ingeniero | Ejecuta `pnpm chaos:all` | Stack recién arrancado | chaos-autoscaler | 10 experimentos con aserciones, rollback garantizado y artefacto | **10/10 PASS**, 0 DIRTY, artefactos en `artifacts/chaos/` |
| QA-18 | Operador | Investiga una reserva por su `transactionId` | Tras una reserva | booking (`tx_log`) + panel | Cascada con cada fase, participante y duración | Fases prepare/commit de seat-lock y billing presentes, mismo `traceId` |
| QA-19 | Comprador | Su reserva se confirma | Panel abierto | SSE edge → panel | El mapa se repinta en vivo | `seat_sold` en el panel **< 500 ms** tras el 201 (p95), 0 perdidos |
| QA-20 | Ingeniero | Ejecuta `pnpm invariants` tras demo/caos | Cualquier momento | APIs de auditoría | Verifica los 5 invariantes globales | **5/5** invariantes, 0 incoherencias |

## 6. Seguridad básica / Durabilidad / Modificabilidad

| ID | Fuente | Estímulo | Ambiente | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-21 | Cliente abusivo | Ráfaga de un solo usuario por encima de 20 rps | Operación normal | edge (rate limit) | Se limita al usuario sin afectar a los demás | 429 con `Retry-After` para ese usuario |
| QA-22 | Atacante / error humano | Lanza caos sin token o contra un contenedor fuera de la allowlist | Operación normal | chaos-autoscaler | Rechazo; nada se toca | 401/403; Postgres, Toxiproxy y el propio orquestador nunca son objetivo |
| QA-23 | Orquestador / SO | `docker kill` del coordinador con 20 tx en PREPARING | Ráfaga de reservas | booking (WAL + recovery) | Al volver, el recovery termina todas (presumed abort) | **20/20** terminales coherentes, **0 in-doubt**, 0 COMMITTED perdidos (RNF-05) |
| QA-24 | Ingeniero | Cambia `RETRY_BUDGET_RATIO` / `CB_MINIMUM_REQUESTS` por entorno | Despliegue | edge (config) | El comportamiento cambia sin tocar código y es medible (A/B) | A/B reproducible en F6 con números distintos por configuración |

## Escenarios añadidos en el ATAM v2 (2026-11-28)

| ID | Fuente | Estímulo | Entorno | Artefacto | Respuesta | Medida de respuesta |
|---|---|---|---|---|---|---|
| QA-25 | Pico de demanda | 300 reservas/s sostenidas (por encima de la capacidad) | Datos limpios, en caliente | edge (control de admisión) | Lo que excede la capacidad se rechaza al instante; lo admitido mantiene su latencia | p95 de lo admitido < 400 ms (RNF-02), 0 errores 5xx/timeouts, rechazos con 503 + `Retry-After`. **Medido (4 A/B):** con la configuración entregada, 0 errores en todos los escalones y recuperación en ≈ 1 s; sin control, de 103 a > 4000 errores y dos veces sin recuperación en > 4 min. p95 de lo admitido 293–299 ms (host limpio) a ≈ 460 ms (host degradado por R-26) ⇒ **RNF-02 bajo sobrecarga: parcial** |
| QA-26 | Red / hardware degradado | Las respuestas de los seguidores al líder de seat-lock tardan +300 ms (fallo gris) | Carga de 8 reservas/s | seat-lock (detección de fallos) | El sistema sigue sirviendo y, idealmente, depone al líder lento | ≤ 1 líder por término, 0 violaciones, éxito ≥ 90 %. **Medido (CH-11, 3 corridas):** seguridad OK; éxito 83.5–87.8 % ⇒ **FAIL**; el líder no se reemplaza (R-16 abierto) |
