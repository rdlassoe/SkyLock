# ATAM 01 — Árbol de utilidad

Raíz: **Utilidad de SkyLock** = vender los últimos asientos de un evento a cientos de compradores
concurrentes **sin sobreventa, sin doble cobro y sin dejar de vender ante fallos**.

Prioridad de cada hoja: **(importancia para el negocio, dificultad técnica)** con H/M/L.
Los identificadores `QA-xx` son los escenarios de [`02-scenarios.md`](02-scenarios.md); la
evidencia de cada uno está en [`06-evidence/README.md`](06-evidence/README.md).

```
Utilidad
├── 1. Corrección / Consistencia
│   ├── Exclusión mutua de asientos ............ (H,H) QA-01 1000 reservas sobre 50 asientos ⇒ 50 vendidos
│   ├── Atomicidad reserva + cobro ............. (H,H) QA-02 fallo de billing en prepare ⇒ abort sin cobro
│   ├── Sin doble cobro ante zombi ............. (H,H) QA-03 primario de billing pausado y reanudado
│   └── Precio coherente entre réplicas ........ (M,M) QA-04 rebase con una réplica caída converge < 3 s
├── 2. Disponibilidad
│   ├── Tolerancia a la caída del líder ........ (H,H) QA-05 matar líder seat-lock con carga
│   ├── Failover de billing .................... (H,H) QA-06 docker stop del primario en ráfaga de cobros
│   ├── Particiones ............................ (H,H) QA-07 split-brain 1|2 en seat-lock
│   └── Auto-recuperación ...................... (M,M) QA-08 docker rm -f de una réplica ⇒ self-heal
├── 3. Rendimiento
│   ├── Latencia de reserva .................... (H,M) QA-09 p95 < 400 ms a 200 RPS
│   ├── Throughput de lecturas ................. (M,L) QA-10 ≥ 500 RPS en /seats y /pricing sin 5xx
│   ├── Contención extrema ..................... (H,H) QA-11 20 compradores por asiento: latencia y abortos
│   └── Saturación controlada .................. (M,M) QA-12 curva de saturación: sin colapso tras el codo
├── 4. Resiliencia del borde (disponibilidad percibida)
│   ├── Errores parciales aguas abajo .......... (H,M) QA-13 30 % de errores en booking ⇒ éxito ≥ 95 %
│   ├── Sin tormenta de reintentos ............. (H,M) QA-14 100 % de errores ⇒ amplificación < 1.5×
│   ├── Dependencia lenta ...................... (M,M) QA-15 pricing con 2 s de latencia ⇒ caché stale
│   └── Pérdida de paquetes .................... (M,M) QA-16 50 % de conexiones cortadas en el borde
├── 5. Testabilidad / Observabilidad
│   ├── Caos reproducible con veredicto ........ (H,M) QA-17 CH-01..CH-10 con aserciones y rollback
│   ├── Traza end-to-end de una reserva ........ (M,M) QA-18 cascada 2PC reconstruible por traceId
│   ├── Panel en vivo .......................... (M,L) QA-19 evento de asiento en el panel < 500 ms
│   └── Invariantes verificables ............... (H,L) QA-20 verify-invariants tras la demo
└── 6. Seguridad (básica) / Modificabilidad
    ├── Abuso por cliente ...................... (M,L) QA-21 rate limit por usuario (429)
    ├── Caos solo autorizado y acotado ......... (H,L) QA-22 sin token o fuera de allowlist ⇒ rechazo
    ├── Durabilidad ante kill -9 ............... (H,H) QA-23 kill del coordinador con 20 tx en vuelo
    └── Cambio de parámetros sin código ........ (M,L) QA-24 retry budget / CB por variable de entorno (A/B)
```

## Justificación de las prioridades (H,H)

| Hoja | Por qué es H para el negocio | Por qué es H técnicamente |
|---|---|---|
| QA-01 | Vender dos veces un asiento es el fallo que define el producto | Exclusión mutua distribuida con elección de líder y fencing |
| QA-02, QA-03 | Cobrar sin entregar asiento (o dos veces) es dinero real y reclamaciones | 2PC con recovery; epoch fencing con replicación síncrona |
| QA-05, QA-06, QA-07 | Los últimos asientos se venden en ráfagas: caerse esos segundos es perder la venta | Bully + quórum, failover por alias Docker, particiones asimétricas |
| QA-11, QA-23 | El pico real es contención sobre pocos asientos; un crash del coordinador no puede dejar dinero/asientos colgados | Lotes en el líder, group commit, presumed abort + WAL |

## Relación con los RNF del §7

| RNF | Hojas |
|---|---|
| RNF-01 Corrección | QA-01, QA-02, QA-03, QA-20 |
| RNF-02 Rendimiento | QA-09, QA-11, QA-12 |
| RNF-03 Throughput | QA-10 |
| RNF-04 Disponibilidad seat-lock | QA-05, QA-07 |
| RNF-05 Durabilidad | QA-23 |
| RNF-06 Failover billing | QA-06, QA-03 |
| RNF-07 Gossip | QA-04 |
| RNF-08 Resiliencia de borde | QA-13, QA-14, QA-15, QA-16 |
| RNF-09 Observabilidad | QA-18, QA-19 |
| RNF-10 Reproducibilidad | QA-17, QA-20 (`pnpm seed` + `pnpm demo`) |
| RNF-11 Mantenibilidad | QA-24 (+ `pnpm verify`) |
| RNF-12 Seguridad básica | QA-21, QA-22 |
