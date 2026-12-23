# Phase 7 versus Phase 6

## Reproduction

Run `npm run benchmark:phase7` from the Git checkout with Node 22, installed dependencies, Docker Compose, curl, tar and Git history containing `c20f665`. Allow about five minutes. The runner compiles the archived Phase 6 API and worker and compares them with the current build. It uses the same simulator, disposable database schema, 100 riders with two slots each, five restaurants, 50 customers and 300 orders spread across 120 seconds. It bypasses the application .env. Local ports are 33456, 33457, 55434 and 56381.

Phase 6 uses weighted greedy dispatch with global Redis GEO. Phase 7 enables H3 and the [local synthetic OSRM Table fixture](../scripts/road-fixture.mjs). The fixture models a grid at 25 km/h with a single bridge across a north-south barrier. No real map data or external API is involved. Seed 42 controls idle GPS jitter. Scheduling, IDs and trips can vary. The two runs share a development machine with other work, including regression tests.

The simulator advances one trip stage every five seconds independent of distance. Only the isolated benchmark raises the implied speed threshold to 3000 km/h for these jumps. The regression suite covers GPS rejection at normal thresholds. Simulated pickup prediction error measures the absolute difference between the selected ETA and time from offer creation to pickup. The accelerated clock makes this unsuitable for calibrating road ETAs. Assignment latency includes the 1.5-second poll interval. The READY-to-offer proxy uses PostgreSQL creation timestamps, which reflect transaction start and exclude work later in that transaction.

## Bridge scenarios

Run `npm run benchmark:bridge` to isolate ranking from scheduling. Each of 200 cases has two idle riders with equal history and fresh GPS. One is 98 m away across the barrier. The other is 222 m away on the pickup side. Pickups vary in latitude from 28.6060 to 28.6259. The only bridge is at 28.6200.

| Ranking input | Fastest choice | Mean modeled pickup | Mean extra time over fastest |
|---|---:|---:|---:|
| Phase 6 distance rule | 11/200 | 200.16 s | 168.66 s |
| Phase 7 supplied route times | 200/200 | 31.50 s | 0 s |

The microbenchmark uses the shared ranking function with and without exact synthetic times. It intentionally gives the road ranker the same times used to evaluate its decisions. It verifies that route information changes selection when straight-line distances mislead. Real ETA accuracy requires timestamped travel traces and independent observed pickup times.

## End-to-end results

| One paired run | Phase 6 | Phase 7 |
|---|---:|---:|
| Orders delivered | 300/300 | 300/300 |
| Offers using road times | 0/300 | 300/300 |
| Distinct riders | 100 | 95 |
| Offers to busy riders | 0 | 1 |
| Mean straight-line pickup distance | 420 m | 401 m |
| READY to offer transaction start p95 | 7.57 ms | 19.88 ms |
| Assignment p50 | 729 ms | 835 ms |
| Assignment p95 | 1454 ms | 1445 ms |
| Assignment p99 | 1505 ms | 1500 ms |
| Assignment max | 1514 ms | 1510 ms |
| Mean READY to pickup | 3.894 s | 3.840 s |
| Mean READY to delivered | 13.894 s | 13.839 s |
| Pickup ETA mean absolute error against simulated ticks | 74.620 s | 67.773 s |
| Duplicate assignments / capacity violations | 0 / 0 | 0 / 0 |
| Unassigned orders / load mismatches | 0 / 0 | 0 / 0 |

Both runs passed SSE tracking and database reconciliation. In this sample Phase 7 covered 19 m less straight-line distance per pickup and used five fewer riders. Median assignment increased by 106 ms and p95 decreased by 9 ms. The 55 ms change in mean simulated delivery time is small compared with one movement tick. The experiment does not establish an overall speedup or isolate H3 cost from routing. Repeat on a quiet host with alternating run order and realistic traces before tuning fleet fairness, routing budgets or default search modes.
