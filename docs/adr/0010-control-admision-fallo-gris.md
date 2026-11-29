# ADR-0010 — Control de admisión adaptativo (R-23) y experimento de fallo gris (R-16)

- **Estado:** aceptado (cierre ATAM v2, 2026-11-28)
- **Relacionados:** ADR-0003 (seat-lock), ADR-0008 (edge), ATAM `03-analysis.md` (R-16, R-23)

## Contexto

El ATAM v1 dejó dos riesgos abiertos con evidencia medida:

- **R-23 — sin control de admisión.** La curva de saturación (k6, escalones 50→300 RPS) mostraba
  el codo en ≈ 200 RPS y colapso a 300 RPS: la sobrecarga se convertía en colas y timeouts de 10 s
  en lugar de rechazos baratos.
- **R-16 — fallo gris.** Un líder de seat-lock lento pero vivo sigue renovando su lease y nadie lo
  depone (CH-07 lo observó con la CPU estrangulada).

## Decisión

### 1. Límite de concurrencia adaptativo en el edge (R-23)

`POST /v1/reservations` pasa por un `AdaptiveLimiter` (`edge-proxy/src/domain/resilience.ts`)
antes de reenviarse a booking:

- **AIMD guiado por latencia.** Cada respuesta actualiza una EWMA de latencia (α = 0.1). Si la EWMA
  está bajo el objetivo (`ADMISSION_TARGET_MS` = 300 ms, por debajo del RNF-02 de 400 ms) el límite
  crece +1/límite; si lo supera, o la petición vence su deadline (504/timeout), se multiplica por
  `ADMISSION_DECREASE` (0.8), como mucho una vez cada `ADMISSION_COOLDOWN_MS` (200 ms).
- **Rechazo barato.** Lo que excede el límite recibe al instante `503 BACKPRESSURE` con
  `Retry-After`, sin tocar booking, seat-lock ni Postgres.
- **Parámetros: límite conservador + clientes que reintentan.** Inicial **40**, máximo **80**,
  mínimo 8, y dos reglas de recuperación: con latencia por debajo de la mitad del objetivo el límite
  crece +1 por éxito (no +1/límite), y si pasan `ADMISSION_RECOVER_MS` (5 s) sin señales de
  sobrecarga vuelve al inicial (sin ella, tras el failover de una demo el límite se quedaba en el
  mínimo: no hay éxitos con los que crecer si el tráfico cesa). Historia del ajuste, toda medida:
  1. Máximo 400: con carga baja el límite subía a 400 y ante la sobrecarga tardaba ≈ 5 s en bajar.
  2. Máximo 80 (ley de Little: ≈ 150 RPS × 0.25 s ≈ 40 en vuelo): a 300 RPS p95 293–299 ms y 0
     errores, pero el Acto 1 de la demo (200 compradores simultáneos) pasaba de 100 × 201 + 100 × 409
     a ≈ 16 × 201 + 184 × 503.
  3. Se probó subir a inicial 200 / máximo 250 para "dejar pasar" la ráfaga: en local funcionaba,
     pero en el runner de la CI (más lento, en frío) la ráfaga saturaba booking ⇒ **183 × 504** con
     los 100 asientos vendidos (resultado desconocido para el cliente), y a 300 RPS sostenidos el p95
     subía a 657 ms. Descartado.
  4. **Decisión final:** volver al límite conservador y que el cliente se comporte como un cliente
     real de un sistema que desprende carga: ante 503/504 reintenta tras `Retry-After` con la **misma
     Idempotency-Key** hasta una respuesta definitiva. La demo y el simulador del panel lo hacen. La
     ráfaga entra escalonada: demo 6/6 con exactamente 100 × 201 + 100 × 409 (228–895 reintentos,
     1.4–3.1 s), incluida la primera en frío. El problema no era el límite, era el cliente.
- **Desactivable** con `ADMISSION_ENABLED=false` para el A/B.
- **Observable:** `edge_admission_limit`, `edge_admission_rejected_total`, `admission` en
  `/v1/metrics/summary` y `/v1/edge/upstreams`, y una tarjeta en el panel (Métricas).

### 2. CH-11: fallo gris medido, no mitigado (R-16)

Nuevo escenario de caos: 300 ms de latencia en las respuestas de los seguidores al líder
(Toxiproxy `sl-L-*`). El líder sigue por debajo de su lease (900 ms) y no se depone. Aserciones de
**seguridad y recuperación** (≤ 1 líder por término, éxito ≥ 90 % durante el fallo, p95 < 1 s al
retirarlo, 0 violaciones) y mediciones informativas de R-16: `leaderReplaced`, `p95BeforeMs`,
`p95DuringMs`.

No se implementó la deposición por latencia (phi-accrual) a dos días de la entrega: tocar el
consenso sin una campaña completa de caos era un riesgo de corrección mayor que el beneficio
(véase R-25 en ADR-0003).

## Resultados medidos

**A/B definitivo — configuración entregada** (inicial 40, máximo 80, reglas de recuperación; edge
recreado antes de cada lado; seat-lock con ≈ 500 MB por réplica por R-26, así que el host está más
cargado que en las mediciones de la mañana):

| Escalón | Sin control: aceptadas / errores / p95 / p99 | Con control: aceptadas / rechazadas 503 / errores / p95 / p99 |
|---|---|---|
| 50 RPS | 1001 / 0 / 245 / 323 ms | 1000 / 0 / 0 / 193 / 250 ms |
| 100 RPS | 2001 / 0 / 254 / 289 ms | 1911 / 57 / 0 / 449 / 1138 ms |
| 200 RPS | 1481 / **2032** / **2479** / 2895 ms | 2033 / 1649 / **0** / 473 / 811 ms |
| 300 RPS | **1 / 33** (el resto descartado por k6: el sistema ya no respondía) | 2024 / 3519 / **0** / 457 / 880 ms |
| Recuperación tras la carga | 3 s | 1 s |

Lectura: con control de admisión **no hay ni un error en ningún escalón** y el sistema sigue
atendiendo ≈ 100 reservas/s aunque lleguen 300; sin control colapsa ya a 200 RPS (2032 errores, p95
2.5 s) y a 300 RPS prácticamente no atiende. El p95 de lo admitido (≈ 450–470 ms) queda por encima
de RNF-02 (400 ms) en este estado del host: el límite protege la disponibilidad, no garantiza la
latencia cuando la capacidad base ya está degradada (R-26). Invariantes 5/5 tras ambas curvas.

**A/B con inicial 200 / máximo 250 (descartado; edge recreado antes de cada lado; seat-lock ya con
≈ 500 MB por réplica, R-26).**

| Escalón | Sin control: aceptadas / errores / p95 / p99 | Con control: aceptadas / rechazadas 503 / errores / p95 / p99 |
|---|---|---|
| 50 RPS | 1001 / 0 / 172 / 215 ms | 1001 / 0 / 0 / 171 / 203 ms |
| 100 RPS | 2001 / 0 / 186 / 228 ms | 2001 / 0 / 0 / 214 / 383 ms |
| 200 RPS | 4001 / 0 / **547** / 712 ms | 2997 / 485 / 0 / 389 / 511 ms |
| 300 RPS | **260 / 2204** / 1223 / 1263 ms (1038 descartadas) | **2954** / 2919 / **14** / 657 / 1485 ms |
| Recuperación tras la carga | **> 260 s sin volver a estar sano** | 0 s |

Lectura: este ajuste priorizaba **tolerar ráfagas** (la demo y el simulador de
competencia dependen de ello) sobre la latencia bajo sobrecarga **sostenida**. A 300 RPS sostenidos
el p95 de lo admitido (657 ms) ya **no cumple RNF-02**; con los parámetros intermedios (máximo 80)
sí lo cumplía (293–299 ms), pero rechazaba ráfagas sanas. Lo que se mantiene en las tres mediciones:
**sin control de admisión el sistema colapsa y no se recupera solo; con control sigue sirviendo y se
recupera al instante.** Por eso se descartó (ver la decisión final arriba).

**A/B con máximo 80, inicial 40 (código previo a las reglas de recuperación).**

| Escalón | Sin control: aceptadas / errores / p95 / p99 | Con control: aceptadas / rechazadas 503 / errores / p95 / p99 |
|---|---|---|
| 50 RPS | 1001 / 0 / 151 / 183 ms | 1001 / 0 / 0 / 143 / 148 ms |
| 100 RPS | 2001 / 0 / 162 / 196 ms | 2001 / 0 / 0 / 147 / 166 ms |
| 200 RPS | 4001 / 0 / **512** / 696 ms | 3978 / 23 / 0 / 196 / 321 ms |
| 300 RPS | **937 / 4268** / 1923 / 2332 ms (796 iteraciones descartadas) | **4895** / 1106 / **0** / **299** / **456 ms** |
| Recuperación tras la carga | **> 258 s sin volver a estar sano** (se recuperó después) | 0 s |

Invariantes 5/5 tras ambas curvas. Sin control, a 200 RPS ya se incumple RNF-02 (p95 512 ms) y a
300 RPS el sistema colapsa: 4268 errores y no vuelve a estar sano en más de 4 minutos. Con control,
cumple RNF-02 en todos los escalones con 0 errores, a cambio de rechazar rápido el 18 % a 300 RPS.

**Primer A/B (misma mañana, antes de corregir la señal de sobrecarga).** Mismo procedimiento:

| Escalón | Sin control: aceptadas / errores / p95 / p99 | Con control: aceptadas / rechazadas 503 / errores / p95 / p99 |
|---|---|---|
| 50 RPS | 1001 / 0 / 141 / 147 ms | 1001 / 0 / 0 / 145 / 152 ms |
| 100 RPS | 2001 / 0 / 145 / 158 ms | 2001 / 0 / 0 / 147 / 159 ms |
| 200 RPS | 4001 / 0 / 193 / 233 ms | 3912 / 89 / 0 / 227 / 472 ms |
| 300 RPS | 5898 / **103** / **837** / **1256 ms** | 5584 / 417 / **0** / **293** / **340 ms** |

Lectura: por debajo de la capacidad el limitador es invisible (mismas latencias a 50–100 RPS). A
200 RPS empieza a recortar picos (2 % rechazado, p95 algo mayor por el ajuste del límite). A 300 RPS
es donde gana: sin control, RNF-02 se incumple (p95 837 ms) y aparecen errores; con control, lo
admitido cumple RNF-02 y no hay errores, a cambio de rechazar rápido el 7 % (−5 % de reservas
aceptadas). Primer intento descartado: con `ADMISSION_MAX=400` y el log de seat-lock sin compactar
(R-26) el sistema estaba degradado y la comparación no era válida.

**CH-11 (3 corridas).** Éxito durante el fallo 0.878 / 0.835 / 0.835 (umbral 0.9 ⇒ FAIL 3/3); p95
antes 142–189 ms, durante 1208–1243 ms, después 142–182 ms; `leaderReplaced = 0` en las tres;
≤ 1 líder por término y 0 violaciones de invariantes. El FAIL es el riesgo R-16 medido: no se relajó
el umbral.

**Hallazgo de la regresión: qué cuenta como sobrecarga.** La primera versión trataba cualquier 5xx
como señal de sobrecarga. En F6 (30 % de errores rápidos inyectados en booking) eso hundía el límite
y el edge rechazaba peticiones sanas: RNF-08 cayó a **77.7 %** (FAIL). Un 5xx rápido no es
sobrecarga; ahora solo cuentan la latencia (EWMA) y el vencimiento del deadline (504/timeout). Tras
el cambio: F6 PASS (97.0 %, amplificación 1.45×).

## Consecuencias

- **+** El sistema degrada de forma controlada: por encima de su capacidad rechaza rápido y lo que
  admite mantiene su latencia.
- **−** Un cliente puede recibir 503 aunque el sistema "aguantara" esperando; el `Retry-After` lo
  mitiga. El límite es por instancia de edge (con varias instancias habría que repartirlo).
- **−** R-16 sigue abierto; CH-11 lo deja medido y reproducible para quien lo aborde.

## R-27 — escritura ambigua del WAL de billing (hallazgo de este ADR, corregido)

Tras la curva sin control de admisión, `pnpm invariants` dio **I4 FAIL: 90 transacciones atascadas**
(73 COMPENSATING, 17 ABORTING) y las reservas nuevas devolvían 503. Billing respondía 500 a cada
compensación: el primario (nodo 2) creía que su último LSN era 186110, pero su tabla
`replication_log` ya tenía hasta el 186122. Causa: con Postgres saturado, el INSERT de las entradas
recibidas del primario anterior se guardó pero la llamada devolvió *Query read timeout*; el nodo no
las anotó en memoria y, al ser promovido, cada escritura nueva chocaba con un LSN existente
(clave duplicada), para siempre.

Corrección (`billing/src/domain/node.ts`): toda escritura del WAL pasa por `appendWal`; si falla, el
nodo relee de la base lo que realmente quedó persistido y realinea su log (`reconcileIfSuspect`,
también antes de procesar un lote, de aceptar replicación y de promoverse). Dos tests reproducen el
escenario (pasivo y primario) y **fallan sin el arreglo**. Tras desplegarlo, las 90 transacciones se
resolvieron solas en < 20 s, ambos nodos quedaron en el mismo LSN y los invariantes 5/5 en PASS. La
seguridad nunca se rompió: I1–I3 e I5 estuvieron en PASS también durante el bloqueo.

