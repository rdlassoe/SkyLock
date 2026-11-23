# ATAM 06 — Evidencia

Toda afirmación del ATAM remite a un artefacto JSON producido por una prueba automatizada contra el
stack real. Los artefactos viven en `artifacts/` (no se editan a mano):

| Carpeta | Productor | Contenido |
|---|---|---|
| `artifacts/f2` … `f8` | `scripts/fN-checkpoint.ts` | aserciones (observado vs esperado), evidencia cruda, veredicto |
| `artifacts/chaos/CH-XX-<ts>.json` | chaos-autoscaler (`pnpm chaos:all`) | timeline, mediciones, aserciones, carga (con histograma de códigos HTTP), rollback |
| `artifacts/load/*.json` | k6 (`tests/load/k6/*.js`) | resumen k6: latencias, fallos, RPS, umbrales; el sufijo indica la condición (`-cold`, `-after-idle60s`, `-phaselog-async-*`…) |
| `artifacts/demo` | `pnpm demo` | los 7 actos de la exposición con sus números |
| `artifacts/invariants` | `pnpm invariants` | los 5 invariantes globales |

**Matriz escenario → test → resultado:** [`matrix.md`](matrix.md), generada con
`pnpm evidence` a partir del artefacto más reciente de cada prueba.

## Cómo reproducir toda la evidencia

```bash
pnpm up && pnpm seed
pnpm verify              # estática + tests unitarios
pnpm verify:stack        # checkpoints F2–F8 + CH-01..CH-10 + invariantes (≈ 15 min)
pnpm load:reservations   # RNF-02 (calentar antes con -e DURATION=20s para medir en régimen)
pnpm load:reads          # RNF-03
pnpm demo
pnpm evidence
```

## Notas de honestidad

- Los artefactos con veredicto FAIL **se conservan**: son las corridas que destaparon los hallazgos
  (R-15, R-17, R-18, R-20, R-22…). El histórico PASS/total está al final de `matrix.md`.
- Las cargas corren en un solo host (Docker Desktop, Windows 11). A 400 RPS el propio Docker Desktop
  dejó de responder; ese escalón no tiene artefacto válido (los artefactos con `"valid": false` son
  setups fallidos y no cuentan como resultado).
- Capturas del panel: las 6 vistas se verificaron en el navegador durante F8 (mapa, cascada,
  topología, métricas, precios, caos con CH-05 lanzado desde la UI); la verificación automatizable
  equivalente es `scripts/f8-checkpoint.ts`.
- **NO VERIFICADO**: coste de la replicación síncrona de billing (A/B async), coste de Toxiproxy
  (A/B sin proxy), barrido del TTL de locks, gossip con N > 3, reproducibilidad en máquina limpia
  (RNF-10), cobertura ≥ 80 % (RNF-11).
