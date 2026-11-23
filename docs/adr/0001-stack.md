# ADR-0001 — Stack técnico

- **Estado:** Aceptado (F0)
- **Fecha:** 2026-11-22
- **Relacionados:** ADR-0002 (topología), ADR-0007 (inyección de fallos)

## Contexto

SkyLock debe demostrar algoritmos distribuidos implementados a mano (Bully, gossip,
2PC, replicación activo-pasivo) y ser ejecutable con `docker compose up` en una
máquina de 8 GB / 4 vCPU. El prompt maestro fija el stack (§3) y permite traducirlo
a Java/Spring Boot solo si el curso lo exige.

## Decisión

| Capa | Elección | Versión fijada |
|---|---|---|
| Lenguaje | TypeScript strict | `typescript@5.6.3` |
| Runtime | Node.js LTS | imagen `node:22.11-alpine` |
| HTTP servidor | Fastify | `fastify@5.1.0` |
| HTTP cliente | undici (pool keep-alive, `AbortSignal.timeout`) | `undici@6.21.0` |
| Validación / config | Zod | `zod@3.23.8` |
| Monorepo | pnpm workspaces | `pnpm@9.12.3` (vía `corepack`) |
| Persistencia | PostgreSQL | imagen `postgres:16.4-alpine` |
| Docker SDK | dockerode | `dockerode@4.0.2` |
| Caos de red | Toxiproxy | imagen `ghcr.io/shopify/toxiproxy:2.9.0` |
| Métricas | prom-client | `prom-client@15.1.3` |
| Trazas | OpenTelemetry SDK Node | `@opentelemetry/sdk-node@0.54.2` |
| Pruebas | Vitest / k6 | `vitest@2.1.5`, imagen `grafana/k6:0.54.0` |
| Frontend | React 18 + Vite + Tailwind | `react@18.3.1`, `vite@5.4.11`, `tailwindcss@3.4.15` |
| Servir frontend | nginx | imagen `nginx:1.27.2-alpine` |
| Observabilidad (perfil) | Prometheus + Grafana | `prom/prometheus:v2.54.1`, `grafana/grafana:11.3.0` |

**No se usa Java.** No hay requisito del curso que lo imponga; se conserva un solo
lenguaje para backend, frontend, scripts de caos y pruebas.

## Desviaciones respecto al prompt maestro (declaradas, no silenciosas)

1. **Imagen de Toxiproxy.** El prompt pide `shopify/toxiproxy:2.9.0`. En Docker Hub
   ese repositorio dejó de publicarse en 2.1.x; la 2.9.0 oficial se publica en
   `ghcr.io/shopify/toxiproxy:2.9.0`. Mismo binario, otro registro.
   *Impacto ATAM:* ninguno.
2. **Node en el host.** El host de desarrollo tiene Node 24; los contenedores
   corren Node 22.11 (lo que cuenta para RNF-10). `package.json` declarará
   `"engines": {"node": ">=22.11 <25"}` y `packageManager: pnpm@9.12.3`.

## Alternativas descartadas

| Alternativa | Razón del descarte |
|---|---|
| Express | Mayor overhead por request y sin validación de esquema integrada; perjudica RNF-02/03. |
| Go | Mejor rendimiento bruto, pero dos lenguajes (UI en TS) suben el costo de mantenimiento (RNF-11). |
| Kafka/RabbitMQ para replicación | El objetivo académico es implementar los protocolos; un broker los escondería (§13 anti-trampa). |
| Librería Raft (p. ej. `raft-js`) | Reemplazaría el algoritmo que debe demostrarse (§13.1). |
| `axios`/`fetch` sin pool | Sin control fino de conexiones keep-alive ni de timeouts por intento. |

## Consecuencias

- (+) Un solo `tsconfig.base.json` strict y un único pipeline `pnpm verify`.
- (+) Los algoritmos viven en `domain/` puro, testeables con Vitest sin Docker.
- (−) Node es monohilo: el CPU stress de CH-07 afecta directamente el event loop del
  líder (eso es deseable para el experimento, pero sensible para RNF-02).
- (−) GC pauses de V8 pueden retrasar heartbeats; se mitiga con `HEARTBEAT_INTERVAL_MS=200`
  y umbral de 3 heartbeats perdidos (punto de sensibilidad, ver ATAM).
