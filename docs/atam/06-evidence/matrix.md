# Matriz de evidencia (generada)

> Generada por `npx tsx scripts/evidence-index.ts` a partir del artefacto más reciente de cada prueba (2026-11-23T09:39:57.843Z). No editar a mano.

| Escenario | Test que lo valida | Artefacto | Resultado |
|---|---|---|---|
| QA-01 Exclusión mutua | `scripts/f5-checkpoint.ts` + `f2` (500 al mismo asiento) | `artifacts/f5/checkpoint-2026-11-23T09-34-30-361Z.json` | ✅ SOLD-1: 50<br>✅ SOLD-2: 950<br>✅ X-SEAT: 50 (50 de COMMITTED)<br>✅ INV: 0 |
| QA-02 Abort sin cobro | `scripts/f5-checkpoint.ts` | `artifacts/f5/checkpoint-2026-11-23T09-34-30-361Z.json` | ✅ PREP: 503 ABORTED seat=AVAILABLE bill=UNKNOWN_TX |
| QA-03 Zombi de billing | `scripts/f4-checkpoint.ts` | `artifacts/f4/checkpoint-2026-11-23T09-34-07-864Z.json` | ✅ ZOMBIE-1: 409 NOT_PRIMARY vía réplica (STALE_EPOCH)<br>✅ ZOMBIE-2: UNKNOWN_TX<br>✅ DOUBLE: 0 |
| QA-04 Convergencia gossip | `scripts/f3-checkpoint.ts` | `artifacts/f3/checkpoint-2026-11-23T09-33-53-641Z.json` | ✅ CONV-1: 393<br>✅ CONV-2: 103<br>✅ LWW: 15000/15000/15000 en 41 ms |
| QA-05 Matar líder | CH-01 (`chaos-run.ts`) | `artifacts/chaos/CH-01-2026-11-23T09-36-22-865Z.json` | ✅ PASS — electionMs=2135, writesRecoveredMs=5193, lostCommitted=0, confirmedBeforeKill=36, invariantViolations=0 (histórico 15/22 PASS) |
| QA-06 Failover billing | CH-04 + `f4-checkpoint.ts` | `artifacts/chaos/CH-04-2026-11-23T09-37-05-838Z.json` | ✅ PASS — failoverMs=2036, writesRecoveredMs=1975, duplicateTxIds=0, ledgerMismatchCents=0 (histórico 12/13 PASS) |
| QA-07 Split-brain | CH-10 + CH-02 | `artifacts/chaos/CH-10-2026-11-23T09-38-27-676Z.json` | ✅ PASS — minorityReadOnlyMs=897, majorityLeaderMs=1, maxSimultaneousLeaders=1, leadersAcrossTermsInSample=2, seatHealMs=266, pricingHealMs=6, invariantViolations=0 (histórico 10/10 PASS) |
| QA-08 Self-heal | CH-08 | `artifacts/chaos/CH-08-2026-11-23T09-38-06-246Z.json` | ✅ PASS — recreatedMs=2914, rejoinedMs=1812, invariantViolations=0 (histórico 9/9 PASS) |
| QA-09 p95 reservas 200 RPS (régimen) | `tests/load/k6/reservations.js` | `artifacts/load/reservations-200rps-2026-11-23T08-07-38-737Z-phaselog-async-false.json` | 199 RPS · med 157 · p95 236 · p99 282 ms · fallos 0.12 % |
| QA-09 (frío, sin mitigar) | idem, justo tras recrear booking | `artifacts/load/reservations-200rps-2026-11-23T08-11-04-429Z-cold.json` | 197 RPS · med 161 · p95 362 · p99 1403 ms · fallos 12.30 % |
| QA-09 (frío, pool pre-calentado) | idem | `artifacts/load/reservations-200rps-2026-11-23T08-12-57-220Z-cold-warmpool.json` | 197 RPS · med 167 · p95 866 · p99 1213 ms · fallos 0.03 % |
| QA-10 Lecturas 500 RPS | `tests/load/k6/reads.js` | `artifacts/load/reads-500rps-2026-11-23T08-21-07-025Z.json` | 499 RPS · med 3 · p95 17 · p99 154 ms · fallos 0.02 % |
| QA-11 Contención 20:1 | `scripts/f5-checkpoint.ts` (latencias en `evidence.burst`) | `artifacts/f5/checkpoint-2026-11-23T09-34-30-361Z.json` | ✅ SOLD-1: 50 |
| QA-12 Saturación | `tests/load/k6/saturation.js` | `artifacts/load/saturation-2026-11-23T08-40-07-009Z-50-300rps-post-reinicio-docker.json` | 44 RPS · med 145 · p95 1425 · p99 74560 ms · fallos 26.24 % |
| QA-13 30 % de errores | `scripts/f6-checkpoint.ts` | `artifacts/f6/checkpoint-2026-11-23T09-35-15-040Z.json` | ✅ RNF08-SUCCESS: 98.3 %<br>✅ RNF08-AMP: 1.4<br>✅ AB-0.1: éxito 81.0 %, amp 1.173 |
| QA-14 Tormenta | CH-09 + `f6` STORM | `artifacts/chaos/CH-09-2026-11-23T09-38-15-441Z.json` | ✅ PASS — amplification=0.426, bookingCircuitOpened=2, recoverMs=768 (histórico 15/15 PASS) |
| QA-15 Pricing lento | CH-03 | `artifacts/chaos/CH-03-2026-11-23T09-36-51-512Z.json` | ✅ PASS — readSuccessRate=1, readP95Ms=808, staleServed=77, pricingCircuitsOpen=6, reservationSuccess=1 (histórico 11/16 PASS) |
| QA-16 Conexiones cortadas | CH-06 | `artifacts/chaos/CH-06-2026-11-23T09-37-33-493Z.json` | ✅ PASS — readP95Ms=17, readSuccessRate=1, reservationSuccess=1, bookingReady=1 (histórico 10/11 PASS) |
| QA-17 Caos reproducible | `pnpm chaos:all` | `artifacts/chaos/` | CH-01 PASS · CH-02 PASS · CH-03 PASS · CH-04 PASS · CH-05 PASS · CH-06 PASS · CH-07 PASS · CH-08 PASS · CH-09 PASS · CH-10 PASS |
| QA-18 Traza end-to-end | `scripts/f8-checkpoint.ts` | `artifacts/f8/checkpoint-2026-11-23T09-36-14-227Z.json` | ✅ TRACE: COMMITTED · 6 fases |
| QA-19 Panel en vivo | `scripts/f8-checkpoint.ts` | `artifacts/f8/checkpoint-2026-11-23T09-36-14-227Z.json` | ✅ SSE: 0 ms, 0 perdidos<br>✅ MAP: 20 |
| QA-20 Invariantes | `scripts/verify-invariants.ts` | `artifacts/invariants/checkpoint-2026-11-23T09-38-43-334Z.json` | ✅ I1-I2: 0<br>✅ I3: 1079118434/1079118434/1079118434 · dup 0<br>✅ I4: 0<br>✅ I5: 0 de 200 incoherentes |
| QA-21 Rate limit | `scripts/f6-checkpoint.ts` | `artifacts/f6/checkpoint-2026-11-23T09-35-15-040Z.json` | ✅ RATE: 19 × 429, Retry-After=1<br>✅ AUTH: 401/401/400, reenviadas=0 |
| QA-22 Caos autorizado | `runner.test.ts` (403 sin label, 409 concurrente), `service.test.ts` (token) | `pnpm verify` | tests unitarios en verde (ver salida de `pnpm verify`) |
| QA-23 Kill del coordinador | `scripts/f5-checkpoint.ts` | `artifacts/f5/checkpoint-2026-11-23T09-34-30-361Z.json` | ✅ CRASH-1: ABORTED:20<br>✅ CRASH-2: 0<br>✅ CRASH-3: 20 |
| QA-24 A/B por configuración | `f6` (RETRY_BUDGET_RATIO) + k6 (PHASE_LOG_ASYNC_COMMIT) | `artifacts/f6/checkpoint-2026-11-23T09-35-15-040Z.json` | ✅ AB-0.1: éxito 81.0 %, amp 1.173 |
| Demo de exposición | `scripts/demo.ts` | `artifacts/demo/checkpoint-2026-11-23T09-38-52-851Z.json` | ✅ BURST: 100 vs 100<br>✅ ELECTION: 1347 ms<br>✅ SEAT-WRITES: 1879 ms<br>✅ FAILOVER: 2043 ms<br>✅ INV-2PC: 111 COMMITTED · 111 SOLD · 0 sin cobro |

## Histórico de corridas (PASS / total, incluye las corridas que destaparon los hallazgos)

- `f2`: 16/19
- `f3`: 11/11
- `f4`: 17/23
- `f5`: 16/26
- `f6`: 23/33
- `f8`: 7/7
- `demo`: 5/5
- `invariants`: 6/9
