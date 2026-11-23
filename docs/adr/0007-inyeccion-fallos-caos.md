# ADR-0007 — Inyección de fallos: topología Toxiproxy dirigida, fault endpoints y límites

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Requisitos:** RF-CHAOS-01..07, CH-01..CH-10

## Contexto

Para provocar particiones *asimétricas* y latencia selectiva, el tráfico debe pasar por
Toxiproxy. Si cada nodo expusiera un único proxy de entrada (`to-seatlock-1`), deshabilitarlo
cortaría lo que **llega** al nodo 1 pero no lo que **sale** de él: el líder aislado seguiría
enviando heartbeats a los demás y estos nunca iniciarían elección → la partición sería falsa.

## Decisión

### 1. Un proxy por enlace dirigido (peer i → peer j)
Nomenclatura `<svc>-<from>-<to>`, puerto `1<prefijo><from><to>`:

| Grupo | Proxies | Puertos de escucha | Upstream |
|---|---|---|---|
| seat-lock peers | `sl-1-2, sl-1-3, sl-2-1, sl-2-3, sl-3-1, sl-3-2` | 17012, 17013, 17021, 17023, 17031, 17032 | `seat-lock-<to>:700<to>` |
| pricing peers | `pr-1-2 … pr-3-2` | 17212, 17213, 17221, 17223, 17231, 17232 | `pricing-<to>:720<to>` |
| billing replicación | `bl-1-2, bl-2-1` | 17412, 17421 | `billing-primary:7400`, `billing-passive:7400` |
| edge → pricing | `edge-pr-1..3` | 18201, 18202, 18203 | `pricing-N:720N` |
| edge → booking | `edge-booking` | 18300 | `booking:7300` |
| edge → seat-lock | `edge-sl-1..3` | 18001, 18002, 18003 | `seat-lock-N:700N` |

Cada nodo recibe por env la URL de sus peers ya apuntando a Toxiproxy, p. ej. en
seat-lock-1: `PEERS=2=http://toxiproxy:17012,3=http://toxiproxy:17013`.
Aislar al nodo 1 = deshabilitar `sl-1-*` **y** `sl-*-1`.
`PEER_VIA_TOXIPROXY=false` permite el modo directo (para medir el overhead del proxy en F10).

*Consecuencia:* Toxiproxy es un SPOF **del laboratorio** para el tráfico entre réplicas.
Se documenta como riesgo R-07 y el chaos-autoscaler lo excluye de su allowlist.

### 2. Desviaciones honestas del catálogo CH
| Escenario | Problema | Implementación real |
|---|---|---|
| CH-06 "tirar 50 % de paquetes" | Toxiproxy no tiene toxic de *packet loss* (trabaja a nivel TCP). | Toxic `reset_peer` (timeout 0) con `toxicity: 0.5` en `edge-booking` y `edge-pr-*`: 50 % de **conexiones** se cortan con RST. Equivalente observable para HTTP. Se declara en el informe. |
| CH-07 "stress-ng" | La imagen `node:22.11-alpine` no trae `stress-ng` y añadirlo engorda todas las réplicas. | Docker SDK `container.update({NanoCpus: 50_000_000})` (0.05 CPU) en el líder durante 20 s; luego se restaura. Satura el event loop igual que el stress (heartbeats se retrasan). |
| CH-09 "forzar 100 % 503 en booking" | Toxiproxy no genera respuestas HTTP. | Fault endpoint `POST /internal/faults` en booking (ver §3). |
| CH-10 "desconectar el bridge" | Desconectar `skylock-net` de un contenedor también corta su acceso a Postgres. | Partición por Toxiproxy de los grupos {líder seat-lock, pricing-1} vs. resto; ningún enlace entre grupos. |

### 3. Fault endpoint uniforme (táctica SEI *fault injection*)
Todos los servicios exponen `POST /internal/faults` (y `DELETE` para limpiar), solo si
`FAULT_INJECTION_ENABLED=true` y con `X-Chaos-Token`:
`{mode: "error"|"latency"|"hang", ratio: 0..1, status: 500|503, latencyMs, routes: [glob], ttlMs}`.
Los fallos tienen `ttlMs` obligatorio (máx. 120 s): si el rollback del chaos falla, el fallo
expira solo → no hay "fallos zombis".

### 4. Seguridad del orquestador (RF-CHAOS-04/07)
- Socket `/var/run/docker.sock` montado **solo** en `chaos-autoscaler`, `:ro`.
  Nota: `:ro` impide escribir el *fichero socket*, no restringe la API Docker; la
  restricción real es la allowlist en código. Para endurecer: `tecnativa/docker-socket-proxy`
  con `CONTAINERS=1 NETWORKS=1 POST=1` (perfil opcional, documentado en runbook).
- Allowlist: contenedores con label `com.skylock.project=true` **y**
  `com.skylock.chaos-target=true`. `postgres`, `toxiproxy`, `chaos-autoscaler`, `frontend`
  no llevan `chaos-target`.
- Mutex de 1 experimento destructivo a la vez; `X-Chaos-Token` comparado en tiempo constante.

### 5. Self-heal (RF-CHAOS-02)
Al arrancar, el autoscaler inspecciona los contenedores con `com.skylock.replica-group`
(`seat-lock`, `pricing`, `billing`) y guarda su `Config`/`HostConfig`/`NetworkingConfig`
como **plantilla del estado deseado**. Reconciliación cada 3 s: si falta un miembro, lo
recrea desde la plantilla (mismo nombre, `NODE_ID`, volúmenes, redes), **eliminando** las
conexiones a `skylock-alias-net` (un nodo recreado nunca recupera un alias por sí mismo).
Distingue "parado por un experimento en curso" (no curar hasta `chaos_finished` o hasta
`HEAL_GRACE_MS`) de "ausente" (curar).

## Impacto ATAM
+Testabilidad (fault injection, instrumentation); −Rendimiento (salto extra por Toxiproxy,
medido en F10); riesgo R-07 (SPOF de laboratorio).

## Notas de implementación (F7)

- **Runner declarativo** (`packages/chaos-autoscaler/src/runner.ts`): cada escenario declara
  aserciones `{metric, op, threshold}`; el escenario solo *mide* (`ctx.measure`) y `evaluate()`
  decide. Una métrica ausente o `NaN` es FAIL (nunca PASS por omisión, §13). El rollback se
  registra con `ctx.onRollback` **antes** de que el fallo surta efecto y se ejecuta siempre (LIFO),
  más `toxiproxy /reset` y limpieza de faults; si algo falla, el experimento queda **DIRTY**.
  El estado final se publica solo después de escribir `artifacts/chaos/CH-0X-<ts>.json`.
- **Carga real**: `LoadGenerator` reserva asientos de un evento propio del experimento vía edge
  con JWT; el artefacto guarda tasa de éxito, p95 e **histograma de códigos HTTP**.
- **Hallazgos que destapó F7** (todos corregidos y re-ejecutados):
  1. *Métrica de recuperación optimista* (CH-01): "primer éxito tras el kill" contaba peticiones
     que el nodo ya había procesado antes del fallo (40 ms irreales). Ahora solo cuentan
     peticiones **iniciadas** tras el evento.
  2. *Rollback de CPU silenciosamente ineficaz* (CH-07): `container.update({NanoCpus: 0})` no
     quita el límite en Docker; el nodo quedaba a 0.05 CPU, el Bully lo re-elegía (id más alto) y
     los experimentos siguientes fallaban por un líder lento (prepare de seat-lock ≈ 730 ms).
     Ahora "sin límite" = NCPU del host y se **verifica con inspect** (si no, DIRTY).
  3. *Readiness frágil de booking* (CH-03, relacionado con R-15): un único sondeo de 300 ms
     fallido marcaba al participante "no listo" y booking devolvía ráfagas de 503 en 1–3 ms
     durante un periodo de sondeo completo. Ahora hay **histéresis** (2 fallos seguidos).
  4. *Volumen insuficiente para el circuit breaker* (CH-03): con 2 s de latencia, un lector
     secuencial hace ≈ 9 peticiones en 8 s y nunca alcanza `minimumRequests=20`; el escenario usa
     6 lectores concurrentes (como haría el tráfico real).
- **Fallo gris observado (CH-07)**: con el líder a 0.05 CPU el líder *no* es depuesto mientras
  renueve su lease; las reservas caen a ≈ 12–25 % de éxito durante el estrangulamiento y se
  recuperan < 1 s tras restaurar la CPU. Sin split-brain ni violaciones. Es un trade-off del
  detector por heartbeats (vivacidad ≠ rendimiento) — riesgo R-16 del ATAM.
