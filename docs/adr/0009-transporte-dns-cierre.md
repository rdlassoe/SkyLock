# ADR-0009 — Transporte interno: DNS no bloqueante y cierre ordenado con SSE

- **Estado:** aceptado (F7–F9)
- **Relacionados:** ADR-0001 (stack), ADR-0006 (billing), ADR-0007 (caos), ADR-0008 (edge)

## Contexto

Tres hallazgos de los experimentos de caos y de la regresión de F9 tenían la misma raíz: el
comportamiento del *transporte* (resolución de nombres, cierre de conexiones, el propio harness)
dominaba los tiempos de recuperación medidos, por encima de los algoritmos distribuidos.

1. **CH-01 sin recuperación (F7, 3/3 FAIL).** Tras `docker kill` del líder de seat-lock, booking
   decía `seat-lock: no leader` durante 18 s aunque el nuevo líder estaba elegido en 1.75 s y
   respondía en 0–4 ms. Causa: `dns.lookup` (`getaddrinfo`) corre en el threadpool de libuv
   (4 hilos); el nombre de un contenedor muerto tarda ~2.6 s en fallar en el DNS de Docker y cada
   llamada pendiente a ese nodo (recovery, commits, sondas) ocupa un hilo. Con los 4 ocupados,
   **todas** las resoluciones del proceso (las otras réplicas, `postgres`) hacen cola: la sonda de
   readiness (300 ms) fallaba siempre y el pool de Postgres agotaba su `connectionTimeoutMillis`
   (2 s) ⇒ `Connection terminated due to connection timeout`.
2. **Hueco de cliente de 5.5–6 s en F4 (F9).** El cierre ordenado de billing tardaba 5 s: las
   respuestas SSE están *hijacked* y `app.close()` las esperaba hasta `SHUTDOWN_TIMEOUT_MS`, porque
   el agregador del edge siempre está suscrito a `/internal/stream` de cada nodo.
3. **El harness se medía a sí mismo.** El checkpoint F4 lanzaba `docker stop` con `execFileSync`,
   congelando el event loop del cliente medido mientras duraba el stop (5.4 s por el punto 2).

## Decisión

1. **Resolución c-ares en el cliente HTTP compartido** (`createCaresLookup` en
   `packages/shared/src/http-client.ts`): `Resolver` de c-ares (no usa el threadpool) con un solo
   intento y timeout de 500 ms, caché positiva de 1 s, atajos para IP literal y `localhost`, y
   soporte de `all: true` (autoSelectFamily de Node ≥ 20). `DNS_MODE=system` vuelve a `getaddrinfo`.
   **Revisión F10:** el `Resolver` se crea **por consulta** (con deduplicación de consultas
   concurrentes). c-ares 1.33 (Node 22) cachea respuestas según su TTL y Docker responde TTL 600 s:
   con un resolver de vida larga, tras recrear los contenedores de seat-lock booking siguió
   resolviendo las IP viejas (ECONNREFUSED) y quedó "sin líder" indefinidamente. Con canal nuevo,
   booking ve al nuevo líder ≈ 4 s después de recrear los 3 nodos. Lo mismo en `billing-probe.ts`.
   (CH-04 había pasado "por suerte": Docker reasignaba al nuevo primario la IP liberada en la red
   del alias.)
   Generaliza lo que F4 ya hacía solo en la sonda del failover (`billing-probe.ts`).
2. **Los streams SSE se cierran en `preClose`** (`registerSseRoute`): el cierre ordenado ya no
   espera a conexiones de vida indefinida; los clientes reconectan solos (`retry: 2000`).
3. **`dockerAsync` en el harness** para toda acción de caos lanzada *mientras se mide tráfico*.

## Consecuencias

| Medida | Antes | Después |
|---|---|---|
| CH-01: escrituras recuperadas tras matar al líder | 6.06 s (F7 inicial) · sin recuperar en 15 s (3/3) | **1.51–1.70 s** (4/4) |
| CH-04: escrituras tras el failover de billing | 7.34 s | **1.31 s** |
| F4: hueco visto por el cliente | 5.5–6.0 s (artefacto del harness) | **1.22–1.43 s** |
| CH-01..CH-10 | 7/9 y 9/10 PASS | **10/10 PASS** |

- **+** Disponibilidad: la caída de un nodo ya no degrada el resto de dependencias del proceso.
- **+** Tras recrear contenedores, la IP nueva se ve en ≤ 1 s (caché propia), no en ≤ 600 s.
- **−** Se depende del DNS embebido de Docker (sin `/etc/hosts`); la caché de 1 s puede retrasar
  hasta 1 s ver la IP nueva de un contenedor recreado (el failover de billing usa la URL del alias,
  y el self-heal recrea con el mismo nombre).
- Persiste un cierre de 5 s en billing por peticiones de escritura en vuelo (R-19). Fastify
  responde 503 a las peticiones nuevas durante el cierre, así que el viejo primario no acepta cobros
  y la detección del controller (readiness) no depende de él.
- Tests: `http-client.test.ts` (lookup c-ares), `service.test.ts` (cierre con SSE abierto; falla
  si se quita el hook: el cierre tarda > 12 s).
