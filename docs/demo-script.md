# Guion de demo (5 minutos)

**Preparación (antes de la exposición, ~3 min):** `pnpm up` → `pnpm seed` → abrir
http://localhost:3000 en dos pestañas (**Topología** y **Asientos**) y una terminal en la raíz.
Para narrar con calma: `DEMO_PAUSE_MS=8000 pnpm demo` (pausa de 8 s entre actos). Sin pausa la
demo completa dura ≈ 10 s.

Las cifras "a citar" son las medidas en este entorno (Docker Desktop, Windows 11); la demo imprime
las suyas en vivo y deja `artifacts/demo/checkpoint-<ts>.json`.

---

## 0:00 — El problema (30 s)
**Decir:** "Cientos de personas compiten por los últimos asientos. Tres cosas no pueden pasar:
vender un asiento dos veces, cobrar sin entregar asiento y dejar de vender porque cayó un nodo."
**Mostrar:** pestaña Topología: 3 seat-lock (uno ★ LEADER), 3 pricing con el mismo digest, billing
PRIMARY + PASSIVE, booking listo.

## 0:30 — Acto 1: contención (60 s)
**Ejecutar:** `DEMO_PAUSE_MS=8000 pnpm demo` (o el botón *Reservar* del panel para una reserva
individual).
**Mirar:** línea `2/7`: 200 reservas concurrentes sobre 100 asientos, dos compradores por asiento.
**Citar:** "**100 × 201 y 100 × 409**: exactamente un ganador por asiento; 100 SOLD en el mapa,
0 sobreventa." (En el checkpoint F5: 1000 compradores sobre 50 asientos ⇒ 50 vendidos, 950 × 409.)
**Explicar:** el lock lo concede un líder elegido con Bully, confirmado por mayoría (2 de 3) y con un
*fencing token* `(term << 32) | lsn` que el commit vuelve a comprobar.

## 1:30 — Acto 2: matar al líder (60 s)
**Mirar:** líneas `3/7` y `4/7`; en el panel, el ★ salta a otro nodo y el término sube.
**Citar:** "Elección en **≈ 1.4–2.6 s**, primera reserva confirmada **≈ 2–5 s** después del kill
(objetivos: < 5 s y < 8 s). Ningún lock confirmado se perdió."
**Explicar:** si la red se partiera 1 | 2, la minoría pasaría a READ_ONLY (≈ 0.8–1.1 s): nunca dos
líderes. Ese es el tradeoff T1: perdemos escrituras en la minoría a cambio de no vender dos veces.

## 2:30 — Acto 3: caída del primario de billing (60 s)
**Mirar:** líneas `5/7` y `6/7`.
**Citar:** "El controller detecta la caída en ≈ 1.5–2.1 s, promueve el pasivo y mueve el alias
`billing`: **RTO 1.6–2.2 s**, RPO 0, 0 dobles cobros." Las reservas vuelven en ≈ 2 s.
**Explicar:** si el viejo primario volviera "zombi" e intentara cobrar, su epoch está obsoleto y el
pasivo lo rechaza (409): es por esto que la replicación es síncrona (tradeoff T2).

## 3:30 — Acto 4: verificación (45 s)
**Mirar:** línea `7/7` y el veredicto.
**Citar:** "0 violaciones de invariantes; Σ capturado = Σ transacciones = Σ recibos; cada COMMITTED
tiene su asiento SOLD con el mismo fencing token y su cobro." Opcional: `pnpm invariants`.

## 4:15 — Cierre: lo que aprendimos (45 s)
**Mostrar:** pestaña Caos → historial con CH-01..CH-10 en PASS; pestaña Métricas.
**Decir:** "Los algoritmos funcionaban desde F5; lo que rompía la disponibilidad en caos era el
transporte: DNS bloqueante y cacheado, conexiones, un breaker que abría por azar. Cada hallazgo está
medido antes y después en el ATAM." Citar uno: "matar al líder pasó de **no recuperarse en 15 s** a
**≈ 2 s** al cambiar la resolución DNS."

### Extra si hay tiempo (ATAM v2, 1 min)
**Decir:** "El ATAM no terminó en un informe: cerramos el ciclo." **Mostrar:** pestaña Métricas →
tarjeta *Admisión (R-23)*. **Citar:** "A 300 reservas/s sostenidas, sin control de admisión hubo miles
de errores y el sistema no se recuperó solo en más de 4 minutos; con el límite adaptativo sigue en
pie y se recupera al instante, rechazando con un 503 rápido lo que no cabe." Y la
honestidad: "CH-11 mide el fallo gris (R-16): un líder lento no se reemplaza y el éxito cae al
84–88 %. Lo dejamos medido y reproducible; la mitigación es trabajo futuro."

---

### Si algo falla en vivo
- `VEREDICTO FAIL` en la demo: leer qué aserción falló (la demo restaura los nodos igualmente) y
  ejecutar `pnpm invariants`; ver `docs/runbook.md` §3.
- Panel sin eventos: la insignia "SSE reconectando" indica que el edge se reinició; recarga.
