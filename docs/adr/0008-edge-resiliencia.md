# ADR-0008 — edge-proxy: política de resiliencia (budget, circuit breaker, rate limit)

- **Estado:** Aceptado (F6)
- **Fecha:** 2026-11-23
- **Requisitos:** RF-EDGE-01..10, RNF-08

## Contexto

El prompt fija defaults para el edge (§16): `RETRY_BUDGET_RATIO=0.10` y un circuito
"5 fallos / 10 s". Al implementarlos y medirlos, **ambos hacen imposible RNF-08** (con 30 % de
errores: éxito ≥ 95 % y amplificación < 1.5×). Esta ADR documenta la desviación y la evidencia.

## Decisiones

### 1. Retry budget = 0.5 (no 0.10)
El budget es un token bucket: cada petición de cliente deposita `ratio` tokens y cada reintento
cuesta 1. En régimen, **amplificación ≤ 1 + ratio** aunque el upstream falle al 100 %: ese es el
mecanismo que impide las retry storms.
- Con 30 % de errores independientes y 3 intentos, el éxito ideal es 1 − 0.3³ = 97.3 %, con
  1 + 0.3 + 0.09 = 1.39 intentos por petición. Hacen falta ~0.4 reintentos por petición.
- Con `ratio=0.1` solo hay 0.1 ⇒ éxito ≈ 0.7 + 0.1 = ~80 %.
- **Medido** (`scripts/f6-checkpoint.ts`, booking con 30 % de 503 inyectados):

| Budget | Éxito | Amplificación |
|---|---|---|
| 0.1 (prompt) | **79.7 %** | 1.17× |
| 0.5 (SkyLock) | **96.3 %** | 1.41× |

`0.5` cumple RNF-08 y sigue acotando la amplificación por debajo de 1.5× **por construcción**.
Con booking al 100 % caído (tormenta), la amplificación medida fue 0.12–0.22×, porque además el
circuito se abre.

### 2. Circuit breaker por conteo **y** tasa, con volumen mínimo
Regla: abre si en la ventana (10 s) hay **≥ 5 fallos Y ≥ 70 % de fallos Y ≥ 50 peticiones** (hasta F9: 50 % y 20; ver revisiones abajo).
- Solo conteo: a ~100 rps, un 30 % de errores produce 5 fallos en < 1 s ⇒ circuito siempre
  abierto ante una degradación parcial.
- Sin volumen mínimo (**hallazgo del checkpoint**): con la ventana casi vacía, 5 fallos de 8 por
  azar abrieron el circuito de booking y el éxito cayó al 2.3 % (290 × `CIRCUIT_OPEN`). Con el
  mínimo de 20 peticiones, el éxito fue del 96.3 %.
- `half_open` con 1 sonda; tras la tormenta el circuito se cerró solo en ~5.4 s (`CB_OPEN_MS=5000`).

**Revisión F9 — volumen mínimo 20 → 50 (causa de R-15).** El diagnóstico añadido en F6 capturó
una apertura "inexplicable": ventana `{events: 21, failures: 11, rate: 0.52}` con un 30 % real de
errores. Es varianza de muestra pequeña: simulando la regla del breaker (≥ 5 fallos y ≥ 50 % con
`n ≥ minimumRequests`) sobre ráfagas de 420 intentos con p = 0.3, la probabilidad de apertura falsa es
**6.4 % con 20**, 2.3 % con 30 y **0.29 % con 50** (0.01 % con 100). Como la ráfaga de RNF-08 dura
< 5 s, un circuito abierto por azar no llega a la sonda half-open y la corrida entera cae a ≈ 6 % de
éxito. Coste: con 100 % de errores (CH-09) el circuito necesita 50 intentos en vez de 20 para abrir
(< 1 s a la tasa del experimento). Configurable con `CB_MINIMUM_REQUESTS`; test estadístico con RNG
sembrado en `edge.test.ts` ("volumen mínimo del circuit breaker").

**Revisión final — `CB_OPEN_MS` 5000 → 2500.** En la regresión final CH-04 falló por 268 ms: el
failover de billing duró 2.0 s, pero durante el corte el circuito de booking vio 38/75 fallos, abrió y
se mantuvo abierto 5 s ⇒ escrituras de vuelta en 8.27 s (límite 8 s). La recuperación tras un corte
breve es ≈ corte + `CB_OPEN_MS`. Con 2500 ms: CH-04 **2.5–5.4 s** (3/3), CH-09 sigue conteniendo la
tormenta (amplificación 0.36–0.42×) y se recupera antes (0.5–0.7 s frente a 3.1 s), CH-01 1.98 s.

**Residual de R-15.** La tasa *efectiva* de fallo por intento con el fault del 30 % resultó ser
≈ 36 % (128/351 intentos en F6). A p ≈ 0.4 la simulación da ≈ 15 % de aperturas falsas incluso con
volumen 50. Afecta sobre todo a la pierna B del A/B (budget 0.1, edge recién recreado: 3 de 6 corridas
abrieron); la pierna A (budget 0.5) pasó 6/6 tras el cambio. Propuesta no implementada: umbral de
tasa relativo a la línea base o ventana con más volumen mínimo para fallos parciales.

**Revisión final — `CB_FAILURE_RATE` 0.5 → 0.7 (cierra el residual de R-15).** CH-06 corta el 50 % de
las conexiones: con umbral 0.5 la apertura era una moneda al aire (ventana 54/100 ⇒ 66 % de éxito,
FAIL). Simulación de la regla (volumen 50, ráfagas de 420 intentos):

| Umbral | p real 0.3 | 0.4 | 0.5 | 0.9 | 1.0 |
|---|---|---|---|---|---|
| 0.5 | 0.4 % | 15.2 % | 88.6 % | 100 % | 100 % |
| 0.6 | 0.0 % | 0.5 % | 15.0 % | 100 % | 100 % |
| **0.7** | 0.0 % | 0.0 % | 0.4 % | 100 % | 100 % |

Medido con 0.7: CH-06 100 % de reservas (2/2), CH-09 sigue abriendo el circuito (amplificación
0.42–0.66×), F6 2/2 PASS con la pierna B del A/B limpia por primera vez (80–81 % a 1.17×, sin
aperturas). Ante fallos parciales (< 70 %) la protección la da el retry budget (cota 1 + ratio).

### 3. Rate limit por usuario (20 rps, burst 40) y por IP (1000 rps, burst 2000)
El prompt pide 20/40 "por IP y por usuario". En el laboratorio **toda la carga sale de una sola IP**
(k6 y scripts), así que 20 rps por IP impediría medir RNF-02/03. Se mantiene 20/40 **por usuario**
(sub del JWT) y se configura el límite por IP alto pero finito. En producción se usaría
`X-Forwarded-For` de un balanceador de confianza con el límite por IP del prompt.

### 4. Otras precisiones
- **Panic mode:** si todos los nodos de un grupo están expulsados, se ignora la expulsión (no los
  circuitos abiertos): una sonda de salud pesimista no debe rechazar el 100 % del tráfico.
- **Deadline por intento:** el upstream recibe como `X-Deadline-Ms` el presupuesto de *ese*
  intento (deadline restante ÷ intentos restantes), no el total.
- **Caché de precio:** con todo pricing caído se sirve el último precio (≤ 60 s) con `stale: true`
  y `X-Served-From: edge-cache` (CH-03).
- **JWT HS256** (sin OAuth, §2): el edge valida y propaga `X-User-Id`; los servicios internos
  confían en él (riesgo aceptado en la red interna, documentado).
- **SSE agregado:** el edge se suscribe a `/internal/stream` de los 10 nodos y re-emite con
  deduplicación por id; `?types=` filtra.

## Consecuencias / ATAM
- Tradeoff T4 (retries agresivos) **cuantificado**: +16.6 pp de éxito a cambio de +0.24× de carga.
- Puntos de sensibilidad S-07/S-08/S-09 con números reales (ver tabla del §1).
- **Evidencia:** `packages/edge-proxy/src/domain/edge.test.ts` (simulación de RNF-08 con 2000
  peticiones y ambos budgets) y `artifacts/f6/`.

## Revisión (2026-11-30): sondas prioritarias para circuitos abiertos

Al preparar la exposición, el panel mostraba el circuito de `pricing-3` **abierto indefinidamente**
aunque el nodo estaba sano. Causa: el balanceador p2c elige el nodo con menor EWMA de latencia; la
EWMA de `pricing-3` quedó congelada en ≈ 2 s tras CH-03 (latencia inyectada), así que perdía siempre
el sorteo, nunca recibía la petición que debía servir de sonda y el circuito no pasaba a
`half_open`. Corrección (`forwarder.ts`): un nodo con el circuito abierto y el tiempo de espera
cumplido recibe la siguiente petición como sonda, y una sonda exitosa reinicia su EWMA. Test que
falla sin el arreglo. Verificado: F6 PASS (96.3 %, 1.35×); CH-03, CH-04, CH-09 PASS; CH-06 6/7 PASS
tras el cambio frente a 14/15 antes (fallos ocasionales de tasa similar, justo tras F6).
