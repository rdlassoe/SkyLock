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
- **Acotado por la ley de Little.** Capacidad medida ≈ 150 RPS × ≈ 0.25 s ⇒ ≈ 40 en vuelo: inicial
  40, mínimo 8, **máximo 80**. Un primer ajuste con máximo 400 era inútil: con carga baja el límite
  subía hasta 400 y, al llegar la ráfaga, tardaba ≈ 5 s en bajar mientras la cola ya se había formado.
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

**Control de admisión — A/B final (código definitivo, edge recreado antes de cada lado).**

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
