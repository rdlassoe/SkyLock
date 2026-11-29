# Matriz de evidencia (generada)

> Generada por `npx tsx scripts/evidence-index.ts` a partir del artefacto más reciente de cada prueba (2026-11-29T02:51:42.145Z). No editar a mano.

| Escenario | Test que lo valida | Artefacto | Resultado |
|---|---|---|---|
| QA-01 Exclusión mutua | `scripts/f5-checkpoint.ts` + `f2` (500 al mismo asiento) | `artifacts/f5/checkpoint-2026-11-29T02-46-32-722Z.json` | ✅ SOLD-1: 50<br>✅ SOLD-2: 950<br>✅ X-SEAT: 50 (50 de COMMITTED)<br>✅ INV: 0 |
| QA-02 Abort sin cobro | `scripts/f5-checkpoint.ts` | `artifacts/f5/checkpoint-2026-11-29T02-46-32-722Z.json` | ✅ PREP: 503 ABORTED seat=AVAILABLE bill=UNKNOWN_TX |
| QA-03 Zombi de billing | `scripts/f4-checkpoint.ts` | `artifacts/f4/checkpoint-2026-11-29T02-46-10-750Z.json` | ✅ ZOMBIE-1: 409 NOT_PRIMARY vía réplica (STALE_EPOCH)<br>✅ ZOMBIE-2: UNKNOWN_TX<br>✅ DOUBLE: 0 |
| QA-04 Convergencia gossip | `scripts/f3-checkpoint.ts` | `artifacts/f3/checkpoint-2026-11-29T02-45-57-746Z.json` | ✅ CONV-1: 371<br>✅ CONV-2: 190<br>✅ LWW: 15000/15000/15000 en 357 ms |
| QA-05 Matar líder | CH-01 (`chaos-run.ts`) | `artifacts/chaos/CH-01-2026-11-29T02-48-18-594Z.json` | ✅ PASS — electionMs=2051, writesRecoveredMs=2182, lostCommitted=0, confirmedBeforeKill=36, invariantViolations=0 (histórico 18/25 PASS) |
| QA-06 Failover billing | CH-04 + `f4-checkpoint.ts` | `artifacts/chaos/CH-04-2026-11-29T02-49-00-512Z.json` | ✅ PASS — failoverMs=2070, writesRecoveredMs=1751, duplicateTxIds=0, ledgerMismatchCents=0 (histórico 14/15 PASS) |
| QA-07 Split-brain | CH-10 + CH-02 | `artifacts/chaos/CH-10-2026-11-29T02-50-18-208Z.json` | ✅ PASS — minorityReadOnlyMs=687, majorityLeaderMs=126, maxSimultaneousLeaders=1, leadersAcrossTermsInSample=1, seatHealMs=511, pricingHealMs=5, invariantViolations=0 (histórico 13/13 PASS) |
| QA-08 Self-heal | CH-08 | `artifacts/chaos/CH-08-2026-11-29T02-49-57-787Z.json` | ✅ PASS — recreatedMs=1375, rejoinedMs=1783, invariantViolations=0 (histórico 11/11 PASS) |
| QA-09 p95 reservas 200 RPS (régimen) | `tests/load/k6/reservations.js` | `artifacts/load/reservations-200rps-2026-11-23T08-07-38-737Z-phaselog-async-false.json` | 199 RPS · med 157 · p95 236 · p99 282 ms · fallos 0.12 % |
| QA-09 (frío, sin mitigar) | idem, justo tras recrear booking | `artifacts/load/reservations-200rps-2026-11-23T08-11-04-429Z-cold.json` | 197 RPS · med 161 · p95 362 · p99 1403 ms · fallos 12.30 % |
| QA-09 (frío, pool pre-calentado) | idem | `artifacts/load/reservations-200rps-2026-11-23T08-12-57-220Z-cold-warmpool.json` | 197 RPS · med 167 · p95 866 · p99 1213 ms · fallos 0.03 % |
| QA-10 Lecturas 500 RPS | `tests/load/k6/reads.js` | `artifacts/load/reads-500rps-2026-11-23T08-21-07-025Z.json` | 499 RPS · med 3 · p95 17 · p99 154 ms · fallos 0.02 % |
| QA-11 Contención 20:1 | `scripts/f5-checkpoint.ts` (latencias en `evidence.burst`) | `artifacts/f5/checkpoint-2026-11-29T02-46-32-722Z.json` | ✅ SOLD-1: 50 |
| QA-12 Saturación sin control de admisión | `tests/load/k6/saturation.js` (ADMISSION_ENABLED=false) | `artifacts/load/saturation-2026-11-29T02-35-02-853Z-admission-off-v4.json` | 60 RPS · med 157 · p95 2805 · p99 79614 ms · fallos 26.24 % |
| QA-25 Saturación con control de admisión (R-23) | `tests/load/k6/saturation.js` (ADMISSION_ENABLED=true) | `artifacts/load/saturation-2026-11-29T02-31-27-180Z-admission-on-v4.json` | 131 RPS · med 152 · p95 396 · p99 815 ms · fallos 28.25 % |
| QA-13 30 % de errores | `scripts/f6-checkpoint.ts` | `artifacts/f6/checkpoint-2026-11-29T02-47-10-712Z.json` | ✅ RNF08-SUCCESS: 97.7 %<br>✅ RNF08-AMP: 1.367<br>✅ AB-0.1: éxito 75.7 %, amp 1.170 |
| QA-14 Tormenta | CH-09 + `f6` STORM | `artifacts/chaos/CH-09-2026-11-29T02-50-04-918Z.json` | ✅ PASS — amplification=0.423, bookingCircuitOpened=2, recoverMs=710 (histórico 17/17 PASS) |
| QA-15 Pricing lento | CH-03 | `artifacts/chaos/CH-03-2026-11-29T02-48-45-176Z.json` | ✅ PASS — readSuccessRate=1, readP95Ms=811, staleServed=77, pricingCircuitsOpen=6, reservationSuccess=1 (histórico 14/19 PASS) |
| QA-16 Conexiones cortadas | CH-06 | `artifacts/chaos/CH-06-2026-11-29T02-49-25-053Z.json` | ✅ PASS — readP95Ms=14, readSuccessRate=1, reservationSuccess=1, bookingReady=1 (histórico 13/14 PASS) |
| QA-26 Fallo gris del líder (R-16) | CH-11 | `artifacts/chaos/CH-11-2026-11-28T21-27-23-889Z.json` | ❌ FAIL — maxSimultaneousLeaders=1, leaderReplaced=0, successRateDuring=0.835, p95BeforeMs=189, p95DuringMs=1243, p95AfterMs=176, invariantViolations=0 (histórico 0/4 PASS) |
| QA-17 Caos reproducible | `pnpm chaos:all` | `artifacts/chaos/` | CH-01 PASS · CH-02 PASS · CH-03 PASS · CH-04 PASS · CH-05 PASS · CH-06 PASS · CH-07 PASS · CH-08 PASS · CH-09 PASS · CH-10 PASS · CH-11 FAIL |
| QA-18 Traza end-to-end | `scripts/f8-checkpoint.ts` | `artifacts/f8/checkpoint-2026-11-29T02-48-09-972Z.json` | ✅ TRACE: COMMITTED · 6 fases |
| QA-19 Panel en vivo | `scripts/f8-checkpoint.ts` | `artifacts/f8/checkpoint-2026-11-29T02-48-09-972Z.json` | ✅ SSE: 0 ms, 0 perdidos<br>✅ MAP: 20 |
| QA-20 Invariantes | `scripts/verify-invariants.ts` | `artifacts/invariants/checkpoint-2026-11-29T02-51-23-474Z.json` | ✅ I1-I2: 0<br>✅ I3: 585723012/585723012/585723012 · dup 0<br>✅ I4: 0<br>✅ I5: 0 de 200 incoherentes |
| QA-21 Rate limit | `scripts/f6-checkpoint.ts` | `artifacts/f6/checkpoint-2026-11-29T02-47-10-712Z.json` | ✅ RATE: 19 × 429, Retry-After=1<br>✅ AUTH: 401/401/400, reenviadas=0 |
| QA-22 Caos autorizado | `runner.test.ts` (403 sin label, 409 concurrente), `service.test.ts` (token) | `pnpm verify` | tests unitarios en verde (ver salida de `pnpm verify`) |
| QA-23 Kill del coordinador | `scripts/f5-checkpoint.ts` | `artifacts/f5/checkpoint-2026-11-29T02-46-32-722Z.json` | ✅ CRASH-1: ABORTED:20<br>✅ CRASH-2: 0<br>✅ CRASH-3: 20 |
| QA-24 A/B por configuración | `f6` (RETRY_BUDGET_RATIO) + k6 (PHASE_LOG_ASYNC_COMMIT) | `artifacts/f6/checkpoint-2026-11-29T02-47-10-712Z.json` | ✅ AB-0.1: éxito 75.7 %, amp 1.170 |
| Demo de exposición | `scripts/demo.ts` | `artifacts/demo/checkpoint-2026-11-29T02-51-07-273Z.json` | ✅ BURST: 100 vs 100<br>✅ ELECTION: 1250 ms<br>✅ SEAT-WRITES: 1800 ms<br>✅ FAILOVER: 2047 ms<br>✅ INV-2PC: 111 COMMITTED · 111 SOLD · 0 sin cobro |

## Histórico de corridas (PASS / total, incluye las corridas que destaparon los hallazgos)

- `f2`: 18/21
- `f3`: 13/13
- `f4`: 19/25
- `f5`: 18/28
- `f6`: 25/36
- `f8`: 9/10
- `demo`: 41/51
- `invariants`: 11/16
