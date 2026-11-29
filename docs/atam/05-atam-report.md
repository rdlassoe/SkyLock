# ATAM 05 — Informe final

> Evaluación de la arquitectura de SkyLock con el método ATAM (SEI). Todas las cifras son
> mediciones contra el stack real (`docker compose`, 14 contenedores, un solo host: Windows 11 +
> Docker Desktop/WSL2, 8 GB asignables) y tienen su artefacto en `artifacts/` (índice en
> [`06-evidence/README.md`](06-evidence/README.md)). Lo no medido está marcado **NO VERIFICADO**.

## 1. Contexto de negocio

Venta de los últimos asientos de un evento a cientos de compradores concurrentes. Impulsores:
**(1)** nunca vender un asiento dos veces, **(2)** nunca cobrar sin entregar asiento ni cobrar dos
veces, **(3)** seguir vendiendo ante la caída de cualquier nodo, **(4)** latencia de reserva
aceptable en la ráfaga. Restricción: todo debe correr en un portátil con un solo comando.

## 2. Arquitectura evaluada

| Servicio | Patrón | Réplicas |
|---|---|---|
| edge-proxy | Intermediario: JWT, rate limit, p2c, retries con budget, circuit breaker, outlier ejection, caché stale, agregador SSE | 1 |
| seat-lock | Gestor de locks replicado: Bully + quórum de mayoría, log estilo Raft, lease del líder, fencing tokens | 3 |
| pricing | Gossip push-pull anti-entropía con registros LWW; precio derivado | 3 |
| booking | Coordinador 2PC con WAL, presumed abort, recovery, saga de compensación | 1 (+ recovery) |
| billing | Activo-pasivo con WAL síncrono, epoch fencing, group commit, modo solitario | 2 |
| chaos-autoscaler | Orquestador de caos con aserciones + failover-controller + self-heal (Docker SDK) | 1 |

Decisiones en `docs/adr/0001…0009`. Árbol de utilidad: [`01-utility-tree.md`](01-utility-tree.md).

## 3. Resultados por escenario (resumen)

24 escenarios en [`02-scenarios.md`](02-scenarios.md). Estado final:

| Atributo | Escenarios | Cumplen | No cumplen / parcial |
|---|---|---|---|
| Corrección | QA-01..04 | 4 | — |
| Disponibilidad | QA-05..08 | 4 | — |
| Rendimiento | QA-09..12 | QA-10; QA-09 **en régimen** | QA-09 en frío; QA-11 (latencia bajo contención 20:1); QA-12 colapso a 300 RPS |
| Resiliencia de borde | QA-13..16 | 4 | — |
| Testabilidad / observabilidad | QA-17..20 | 4 | — |
| Seguridad / durabilidad / modificabilidad | QA-21..24 | 4 | — |

### Números clave

| Medida | Objetivo | Medido |
|---|---|---|
| Sobreventa (1000 compradores / 50 asientos) | 0 | **0**: 50 COMMITTED, 950 × 409 |
| Elección tras matar al líder | < 5 s | **1.35–2.58 s** (1.2–1.75 s con el lease de 500 ms, ver R-24) |
| Reservas tras matar al líder | < 8 s | **2.06–5.19 s** (antes de ADR-0009: sin recuperar en 15 s) |
| RTO failover de billing | < 5 s | **1.6–2.2 s**, RPO 0, 0 dobles cobros (reservas de vuelta en 1.7–6.1 s) |
| Convergencia gossip (1 réplica caída) | < 3 s | **264–838 ms** |
| Éxito con 30 % de errores aguas abajo | ≥ 95 %, amp < 1.5× | **96.3–99.0 %**, **1.36–1.44×** |
| p95 / p99 reservas a 200 RPS (en caliente) | < 400 / < 800 ms | **222–263 / 282–363 ms** |
| p95 / p99 reservas a 200 RPS (primer minuto en frío) | < 400 / < 800 ms | **362–866 / 1213–1403 ms** ✗ |
| Lecturas a 500 RPS | 0 × 5xx | **0 × 5xx**, p95 17 ms |
| Evento de asiento en el panel | < 500 ms | llega **48–72 ms antes** que la respuesta 201 |
| Caos CH-01..CH-10 | 10/10 | **10/10 PASS** |
| Invariantes globales | 5/5 | **5/5** tras corregir R-25 (antes: 1 reserva incoherente de 200) |

## 4. Hallazgos (lo que el ATAM y el caos descubrieron)

Ordenados por impacto. Todos se corrigieron salvo indicación, y todos tienen medición antes/después.

0. **Bug de corrección encontrado por los invariantes** (R-25, el más grave). La regresión final
   detectó 1 reserva COMMITTED y cobrada cuyo asiento acabó EXPIRED: seat-lock respondió 200 a un
   CONFIRM cuya entrada fue sobrescrita por un líder nuevo (el waiter se registraba tras perder el
   liderazgo; ocurrió con el líder estrangulado de CH-07). Corregido ligando cada respuesta al término
   de su entrada, con doble verificación SOLD (seat-lock y booking). Test determinista que reproduce
   la carrera y falla sin el arreglo; después, 0/383 incoherencias en una auditoría completa. Es la
   mejor prueba de que la regla de oro (invariantes ejecutables tras cada experimento) funciona: los
   tests de unidad y los 10 escenarios de caos estaban en verde.

1. **El transporte, no los algoritmos, dominaba la disponibilidad** (ADR-0009).
   - `getaddrinfo` bloqueante: tras matar un contenedor, el threadpool de libuv se llenaba y
     booking dejaba de ver al nuevo líder **y** a Postgres ⇒ CH-01 sin recuperación (3/3 FAIL).
     Con c-ares: **1.5–1.7 s**.
   - Caché DNS de c-ares (TTL 600 s de Docker): booking "sin líder" indefinidamente tras recrear
     seat-lock (R-22). Corregido con canal por consulta.
   - SSE secuestrados bloqueaban el cierre ordenado 5 s; el propio harness congelaba al cliente
     medido (`execFileSync`) y fabricaba un "hueco" de 5.5–6 s en F4.
2. **Livelock de elecciones por una entrada demasiado grande** (R-20). Crear un evento de 15 600
   asientos produjo una entrada de log > bodyLimit: 413 en los seguidores, el líder perdía el lease
   en cada término (13+ términos en 8 s, después indefinido, sin escrituras). Corregido con lotes por
   bytes, bodyLimit interno y tope de 5000 asientos por evento.
3. **El circuit breaker abría por azar ante fallos parciales** (R-15, abierto desde F6). La ventana
   capturada mostró 11/21 fallos con un 30 % real. Simulación: 6.4 % de aperturas falsas con
   volumen 20 vs 0.29 % con 50. Tras subir a 50: 4/4 corridas de RNF-08 en PASS (antes, 2 de 3
   FAIL en la misma sesión). Coste medido en CH-09: amplificación 0.02–0.17× → 0.36–0.42× (aún
   < 1.5×). En la regresión final aparecieron dos matices más, también corregidos: la tasa efectiva de
   fallo por intento era ≈ 36 % y CH-06 (50 % de cortes) caía justo en el umbral del 50 % ⇒ tasa del
   breaker **0.7** (simulación: ≤ 0.4 % de aperturas con hasta 50 % de fallos, 100 % con ≥ 90 %); y con
   el circuito abierto 5 s la recuperación tras un corte de 2 s era de 8.3 s (CH-04 FAIL) ⇒
   `CB_OPEN_MS` = 2500 (2.5–5.4 s). Tras ambos cambios CH-06 100 %, CH-09 sigue abriendo, y el A/B de
   F6 quedó limpio por primera vez.
4. **Arranque en frío** (R-21). Las primeras ráfagas tras un arranque abrían el circuito (12.3 % de
   fallos). Pool pre-calentado: 0.03 %. La latencia del primer minuto sigue fuera de RNF-02.
5. **Rollback de caos ineficaz** (R-17): `NanoCpus: 0` no quita el límite de CPU; el nodo
   estrangulado era re-elegido líder y contaminaba los experimentos siguientes.
6. **Readiness sin histéresis** generaba ráfagas de 503 por un único sondeo lento (CH-03).
7. **Fallo gris** (R-16, no mitigado): un líder a 0.05 CPU sigue renovando su lease; las reservas
   caen a 4.5–25 % de éxito mientras dura (sin violar la seguridad). En el ATAM v2 quedó como
   escenario propio (CH-11, +300 ms en los enlaces del líder): 3/3 FAIL de disponibilidad (éxito
   83.5–87.8 %, p95 ×8) sin reemplazo del líder.
8. **Medir bien la seguridad del liderazgo.** CH-02 llegó a registrar "2 líderes": la muestra de las
   3 réplicas no es atómica y los logs mostraron que el líder viejo (término 618) se degradó 126 ms
   *antes* de que el nuevo (619) ganara. La aserción pasó a la propiedad formal (Election Safety: ≤ 1
   líder **por término**), conservando el conteo entre términos como medida informativa.
9. **Pérdida del lease bajo ráfaga** (R-24): con 1000 reservas concurrentes y el Postgres compartido
   saturado, los ACK tardaban > 500 ms y el líder estaba 1.8–3 s en READ_ONLY (394 prepares abortados,
   0 violaciones); 2 de 4 secuencias F4→F5 fallaron. Lease 900 ms / sospecha 1000 ms ⇒ 3/3 PASS, a
   cambio de elegir en 1.35–2.58 s en lugar de ≈ 1.75 s.
10. **Capacidad** (R-23, **mitigado en el ATAM v2**): en el v1, ≈ 200 RPS de reservas y colapso a
   300 RPS. El v2 añadió un límite de concurrencia adaptativo en el edge (ADR-0010). Con la
   configuración entregada: **0 errores en todos los escalones** y recuperación en ≈ 1 s, frente a
   > 2000 errores sin control. El camino tuvo un giro instructivo: el límite conservador rechazaba
   la ráfaga de la demo (16 ganadores + 184 × 503); subir el límite la dejaba pasar en local pero en
   la CI saturaba booking (183 × 504). La solución no era el límite sino el **cliente**: reintentar el
   503 tras `Retry-After` con la misma Idempotency-Key. Demo 6/6 con 100 × 201 + 100 × 409. Con 400 RPS
   el propio Docker Desktop dejó de responder: el host es el límite del laboratorio.
11. **El log sin compactar degrada el sistema con el uso** (R-26, nuevo en el v2): tras ~300 000
   entradas cada réplica de seat-lock ocupaba ~1 GB y bajo carga había elecciones en cadena. Parte del
   "colapso a 300 RPS" del v1 se debía a esto. Y el log vuelve a crecer rápido: tras un día de
   pruebas de carga, cada réplica pasó de 32 MB a ≈ 400 MB.
12. **Un bug de disponibilidad en billing solo visible bajo sobrecarga** (R-27): con Postgres
   saturado, un INSERT del WAL quedó guardado pero la llamada devolvió timeout; el nodo no lo anotó en
   memoria y, al ser promovido en el siguiente failover, cada escritura chocaba con un LSN existente.
   Billing quedó bloqueado y 90 transacciones atascadas, **sin romper la seguridad** (invariantes de
   dinero y asientos en PASS). Lo encontró `pnpm invariants` (I4) tras la curva sin control de
   admisión: otra vez, los invariantes ejecutables vieron lo que nada más vio.

## 5. Riesgos priorizados

| Prioridad | Riesgo | Estado |
|---|---|---|
| 1 | R-16 Fallo gris del líder | Abierto, medido con CH-11 (3/3 FAIL): deposición por latencia de replicación |
| 1a | R-27 Escritura ambigua del WAL de billing | **Corregido** (ADR-0010): realineación con lo persistido |
| 1b | R-26 Log de seat-lock sin compactación | Abierto (nuevo): instantáneas + compactación; operativo: backup + reinicio |
| 2 | R-21 Frío / ráfaga tras inactividad | Mitigado en disponibilidad; latencia residual |
| 3 | R-23 Sin control de admisión | **Mitigado** (ATAM v2): límite adaptativo en el edge, ADR-0010 |
| 3b | R-24 Lease perdido bajo ráfaga | Mitigado (lease 900 ms); mejor: heartbeat por canal propio |
| 4 | R-01 Postgres compartido (SPOF de laboratorio) | Aceptado (entorno) |
| 5 | R-12 Ventana RPO > 0 en modo solitario | Aceptado, acotado por el catch-up |
| — | R-15, R-17, R-18, R-20, R-22, R-25 | Cerrados con evidencia |

Tabla completa: [`03-analysis.md` §4](03-analysis.md#4-riesgos).

## 6. Recomendaciones

1. **Deponer líderes lentos** (R-16): si el p99 de AppendEntries supera un umbral durante N
   heartbeats, ceder el liderazgo (y en Bully, permitir que un nodo sano con mayor prioridad efectiva
   lo desafíe).
2. ~~Control de admisión~~ (R-23): **implementado en el ATAM v2** en el edge (ADR-0010). Pendiente:
   repartir el límite si hubiera varias instancias de edge.
2b. **Compactar el log de seat-lock** (R-26): instantáneas periódicas del estado de asientos y
   truncado del log ya aplicado por la mayoría.
3. **Slow start en el balanceador del edge** (R-21): rampa de peso para un upstream recién listo y no
   contar timeouts de los primeros segundos como fallos del breaker.
4. Medir lo marcado **NO VERIFICADO**: coste de la replicación síncrona de billing (A/B async),
   coste de Toxiproxy (A/B sin proxy), barrido de TTL de locks y gossip con N > 3.

## 7. Lecciones aprendidas

- **Los invariantes ejecutables encontraron lo que nada más vio**: un bug de Raft (respuesta para una
  entrada sobrescrita) con todos los tests y escenarios en verde. Auditar tras cada experimento no es
  opcional.
- **Un experimento de caos solo vale si su rollback está verificado** (R-17) y si el harness no se
  mide a sí mismo (`execFileSync`, F4). Ambos dieron resultados falsos antes de corregirse.
- **Las métricas de recuperación tienen trampa**: "primer éxito tras el fallo" debe contar solo
  peticiones *iniciadas* después del fallo (CH-01 llegó a reportar 40 ms).
- **Las reglas de los breakers son estadística**: un umbral de tasa sobre una ventana pequeña es
  una prueba de hipótesis con mucha varianza; hay que calcular la tasa de falsos positivos.
- **Comparar en condiciones iguales**: la primera optimización "evidente" (commit asíncrono del log)
  no movía el p95; lo que había cambiado entre corridas era el calentamiento (T9).
- La mayoría de los fallos graves vinieron de capas "aburridas" (DNS, keep-alive, límites de body,
  cierre de conexiones), no de Bully, gossip o 2PC, que ya tenían tests de unidad exhaustivos.

## 8. Qué cambiaría con más tiempo

- Implementar las recomendaciones 1–3 y repetir CH-07, la curva de saturación y el frío.
- Un Postgres por servicio (o al menos para seat-lock) para quitar el SPOF y la contención de fsync
  compartida, y medirlo contra la instancia única.
- Trazas distribuidas reales (OpenTelemetry → Jaeger/Tempo); hoy la cascada sale de `tx_log` y el
  `traceparent` se propaga, pero no hay recolector de spans.
- Ejecutar la carga en un host Linux dedicado: Docker Desktop fue el cuello de botella por encima
  de 300 RPS y no permite separar la capacidad del sistema de la del entorno.

## 8. ATAM v2 (2026-11-28): cierre del ciclo medir → cambiar → volver a medir

| Riesgo | Antes (v1) | Táctica | Después (v2) | Evidencia |
|---|---|---|---|---|
| R-23 Sin control de admisión | 200–300 RPS: de 103 a > 4000 errores; dos veces sin recuperarse en > 4 min | Límite de concurrencia adaptativo (AIMD) con 503 inmediato, recuperación y clientes que reintentan | **0 errores en todos los escalones**, recuperación ≈ 1 s; p95 de lo admitido 293–473 ms según el estado del host | `artifacts/load/saturation-*-admission-{off,on}-v{2..5}.json` |
| R-27 (nuevo) Escritura ambigua del WAL de billing | Billing bloqueado tras un failover bajo sobrecarga; 90 tx atascadas | Realinear el log con lo persistido tras un fallo de escritura | 2 tests que fallan sin el arreglo; 90 tx resueltas solas; invariantes 5/5 | `billing/src/domain/billing.test.ts` |
| R-16 Fallo gris | Observado de forma indirecta (CH-07) | Escenario dedicado CH-11 | Medido y reproducible: 3/3 FAIL de disponibilidad, seguridad intacta | `artifacts/chaos/CH-11-*.json` |
| R-26 Log sin compactar (nuevo) | — | Hallazgo al medir R-23 | Documentado; mitigación operativa (backup + reinicio) | runbook §3, este informe §4.11 |
| Cobertura (NO VERIFICADO en v1) | Sin medir | `vitest --coverage` + umbral en CI | Dominio 87–96 % de líneas; total 53.8 % (la infraestructura se valida con checkpoints) | `pnpm test:coverage`, `.github/workflows/ci.yml` |
| Reproducibilidad (NO VERIFICADO en v1) | Sin verificar fuera de este equipo | CI en GitHub Actions: verify + stack completo + demo + invariantes | **Verificada**: la ejecución #1 (commit `8384a47`) levantó el stack desde cero en un runner limpio de GitHub; demo e invariantes PASS | `.github/workflows/ci.yml` |

Se hicieron dos A/B válidos el mismo día, con datos recién reiniciados, el mismo calentamiento
(50 RPS × 30 s) y los mismos escalones (50→100→200→300 RPS, 20 s cada uno); el segundo con el código
final y el edge recreado antes de cada lado. La regresión completa posterior (F2–F8, CH-01..CH-10,
demo, invariantes) quedó en PASS tras corregir dos hallazgos (señal de sobrecarga del limitador y
espera de convergencia en la demo, ADR-0010).

