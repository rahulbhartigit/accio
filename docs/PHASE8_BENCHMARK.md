# Phase 8 versus Phase 7

Both commands require a Git checkout containing Phase 7 commit `c139f33`, Node 22, installed dependencies, Docker Compose, curl and tar. Each runner builds the archived baseline and current code with the installed dependencies. Each version uses a fresh disposable PostgreSQL 16 and Redis 7 stack and its own migrations. Application .env loading is disabled.

## Fault injection

Run `npm run benchmark:recovery` with local ports 25435 and 26382 available.

| Outcome after recovery | Phase 7 | Phase 8 |
|---|---:|---:|
| Committed status changes visible exactly once in tracking history | 0/100 | 100/100 |
| GPS samples persisted, one per distinct rider | 0/100 | 100/100 |

The harness rejects Redis publication calls during 100 paid orders' transitions to ACCEPTED. It restores Redis, accepts one GPS sample from each of 100 riders and fails the first history database write. It restores database access, advances Phase 8 retry deadlines and runs two sweeper ticks. It counts recovered stream entries and history rows. Phase 7 still committed the order state. The missing records were notifications and sampled history.

These are injected call failures in isolated processes. They test recovery and deduplication, not recovery time or physical disk durability. Regression tests also cover transaction rollback, a missing post-publication acknowledgment, concurrent watchdogs, a pickup race, recovering from lost Redis keys, and trimmed SSE replay.

## Normal load

Run `npm run benchmark:phase8` with ports 23456 (override with `BENCH_PORT`), 33457, 55434 and 56381 available. Allow about five minutes. Both runs use weighted matching, H3 and the same [synthetic road fixture](../scripts/road-fixture.mjs). Each simulation creates 300 orders over 120 seconds with 100 riders, capacity two, five restaurants, 50 customers and seed 42. GPS ticks advance trips every five seconds regardless of distance. The isolated runner raises the GPS speed threshold to 3000 km/h for accelerated trips.

Assignment latency spans the READY request through rider acceptance, including 1.5-second polling. The READY-to-offer proxy uses PostgreSQL transaction timestamps and excludes subsequent work inside the offer transaction. Timing is from one pair on a shared machine during other builds and tests. The simulation does not measure real travel times.

| Metric | Phase 7 | Phase 8 |
|---|---:|---:|
| Delivered | 300/300 | 300/300 |
| Routed offers | 300 | 300 |
| Distinct riders | 95 | 97 |
| Offers to busy riders | 1 | 1 |
| Mean straight-line pickup distance | 401 m | 400 m |
| Assignment p50 | 839 ms | 813 ms |
| Assignment p95 | 1460 ms | 1445 ms |
| Assignment p99 | 1506 ms | 1504 ms |
| Assignment max | 1522 ms | 1523 ms |
| READY to offer transaction start p95 | 19.51 ms | 26.02 ms |
| Mean READY to pickup | 3.901 s | 3.849 s |
| Mean READY to delivery | 13.901 s | 13.849 s |
| Duplicate assignments / capacity violations | 0 / 0 | 0 / 0 |
| Load mismatches / final reserved slots | 0 / 0 | 0 / 0 |

Both runs passed SSE tracking and database reconciliation. Phase 8 published all 2,700 outbox events without retries, had no pending events or support alerts, and had persisted 397 GPS history samples at measurement time. The offer transaction started 6.51 ms later at p95 while assignment p95 was 15 ms lower. This single pair shows comparable end-to-end performance under this workload. The evidence for adopting Phase 8 comes from the recovery tests.
