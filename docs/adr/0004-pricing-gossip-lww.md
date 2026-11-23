# ADR-0004 — pricing: gossip push-pull anti-entropía con LWW y demanda por origen

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Requisitos:** RF-PRICE-01..08, RNF-07

## Contexto

Pricing no necesita consistencia fuerte (un precio unos cientos de ms viejo es aceptable),
pero sí convergencia rápida y operar sin líder. El prompt pide LWW sobre `PriceRecord`.
Problema detectado: `demand` **es un contador**. Si dos réplicas incrementan `demand` del
mismo `key` concurrentemente y se fusiona con LWW, se pierde uno de los incrementos.

## Decisión

### 1. Modelo de estado (dos tipos de registro)
- `PriceRecord` (registro LWW, como en el prompt) para `basePrice` (rebase admin) y el
  `currentPrice` publicado. Clave `${eventId}:${zone}`.
- `DemandSlice` — clave `${eventId}:${zone}:${origin}`: **cada réplica solo escribe su propio
  slice** (buckets de 5 s de la ventana de 60 s). Como hay un único escritor por clave, LWW
  sobre slices es libre de conflictos (equivale a un G-Counter por ventana).
  `normalizedDemand = Σ slices vigentes / DEMAND_NORMALIZER`.
- `occupancy` proviene de seat-lock (`GET /v1/events/:id/seats` en cualquier réplica, cada 2 s);
  pricing **nunca** lee la BD de seat-lock.
- Version vector por réplica `{nodeId: counter}`: el contador del origen sube con cada escritura.

### 2. Protocolo (RF-PRICE-01)
Cada `GOSSIP_INTERVAL_MS=500` (±20 % jitter, RNG con semilla inyectable):
1. Elegir `GOSSIP_FANOUT=2` peers al azar (sin incluirse).
2. **Push-pull:** `POST /internal/gossip/pull {digest}` donde
   `digest = {versionVector, entries: {key → [updatedAt, origin, version]}}`.
3. El peer compara y responde `{newer: Record[], want: key[]}`.
4. El iniciador aplica `newer` y envía `POST /internal/gossip/push {records: want}`.
5. Es anti-entropía completa (compara todo el digest cada ronda), no solo rumor mongering:
   un nodo que vuelve de una partición converge aunque no haya escrituras nuevas.

### 3. Resolución de conflictos (RF-PRICE-02)
`merge(a, b) = max por (updatedAt, origin)` — desempate determinista por `nodeId`
lexicográfico. LWW **pierde** la escritura concurrente "perdedora": aceptable para
`basePrice`/`currentPrice` porque son registros que se recalculan, no acumulados. La
demanda no se pierde gracias a los slices por origen.
*Defensa ante relojes:* un registro con `updatedAt > now + MAX_CLOCK_SKEW_MS (2000)` se
rechaza y se cuenta en `gossip_rejected_future_total` (evita que un reloj adelantado
"congele" el precio).

### 4. Fórmula (RF-PRICE-04)
`raw = base × (1 + α·occupancy² + β·normalizedDemand)`, `α=0.5`, `β=0.3`;
`price = clamp(raw, base, base × 2.5)`, redondeado a 50 centavos hacia arriba;
nunca negativo (`base ≥ 0` validado por Zod). Función pura en `domain/price.ts`.

### 5. Convergencia y staleness (RF-PRICE-03/06)
- `converged = true` cuando el hash del digest de las réplicas alcanzables coincide
  (consultado por `GET /v1/gossip/state` a los peers).
- `stale = true` si la réplica no completa una ronda exitosa con ningún peer en
  `STALE_AFTER_MS = 3 × GOSSIP_INTERVAL_MS`; sigue sirviendo su último estado.
- Snapshot en `db_pricing_N` cada 5 s y al apagar; al arrancar: snapshot → gossip.

### 6. Idempotencia de demanda (RF-PRICE-08)
`POST /v1/pricing/:eventId/demand` exige `Idempotency-Key`; la tabla `idempotency`
de la réplica que recibe evita doble aplicación. *Límite conocido:* si el edge reintenta en
**otra** réplica, cada una tiene su tabla → el delta podría aplicarse dos veces. Mitigación:
booking (único llamador) fija la réplica por `hash(Idempotency-Key) mod 3` y solo cae a otra
réplica si la primera responde con error de conexión (no con timeout ambiguo). Riesgo R-05.

## Análisis de convergencia (para la prueba estadística)
Con N=3 y fanout 2, cada ronda un nodo contacta a todos los demás → en el caso sin fallos la
convergencia es 1 ronda; con una réplica caída sigue siendo 1–2 rondas. El test estadístico
(10 000 simulaciones con RNG sembrado, red con pérdida 20 %) debe mostrar `P(≤6 rondas) ≥ 0.99`.

## Alternativas descartadas

| Alternativa | Razón |
|---|---|
| Tabla compartida | Gossip decorativo (§13.3). |
| CRDT PN-Counter completo | Más complejo; la demanda solo crece dentro de la ventana y decae por tiempo. |
| Rumor mongering puro | No repara réplicas que se perdieron el rumor. |
| Líder de precios | Viola RF-PRICE-07 (sin punto único). |

## Impacto ATAM
Tradeoff fanout/intervalo vs. overhead de red (tradeoff #5). Sensibilidad: `GOSSIP_INTERVAL_MS`,
`GOSSIP_FANOUT`, `MAX_CLOCK_SKEW_MS`.

## Notas de implementación (F3)

1. **El precio no se replica; se deriva.** El estado replicado son tres tipos de registro LWW:
   `base` (rebase/seed), `occupancy` (leída de seat-lock por cualquier réplica, escrita solo si
   cambia) y `demand` (clave por origen ⇒ un solo escritor). `currentPrice` se calcula en cada
   lectura con la fórmula del §4. Al converger el estado, todas las réplicas cotizan igual
   por construcción. Esto sustituye al `PriceRecord` con `currentPrice` replicado del §1.
2. **Normalización de demanda** = `min(1, demanda en ventana / capacidad de la zona)`; mientras
   no se conoce la capacidad, se usa `DEMAND_NORMALIZER` (100).
3. **`converged`** = todos los peers contactados en los últimos `STALE_AFTER_MS` (3 × intervalo)
   reportan mi hash de digest. Los peers sin contacto en ese tiempo cuentan como caídos y no
   bloquean la convergencia (RNF-07 con una réplica caída).
4. **Snapshot** cada `SNAPSHOT_INTERVAL_MS` (1 s) y al apagar. Tras un `kill -9` se pierde como
   mucho 1 s de escrituras locales, y los peers las devuelven por gossip si ya las recibieron.
   **Riesgo residual (R-11):** si la réplica muere con incrementos de demanda propios aún sin
   propagar ni guardar, esos incrementos se pierden. Impacto bajo: el precio queda algo más bajo
   y la ventana es de 60 s.
5. **Determinismo del cálculo:** la ventana de demanda usa el reloj de pared de cada réplica.
   Todas comparten el reloj del host, así que el desfase es despreciable. Con relojes muy
   desfasados, dos réplicas convergidas podrían cotizar distinto cerca del borde de un bucket.
6. **Mutaciones detectadas:** quitar el LWW ("gana el último mensaje recibido") y usar una clave
   de demanda compartida hacen fallar, respectivamente, "un mensaje viejo no hace retroceder el
   precio" y los dos tests de demanda concurrente.

**Evidencia:** `packages/pricing/src/domain/pricing.test.ts` (15 tests, incluido el estadístico
con 10 000 simulaciones) y `scripts/f3-checkpoint.ts` contra Docker → `artifacts/f3/`.
