# Phase 10 compared with Phase 9

**Keep a shared queue for this workload.** Both versions delivered every order without a recorded duplicate or capacity violation. Splitting eight worker slots evenly across two unevenly loaded queues increased p95 time to offer by 84 ms in this run. Dedicated queues also require coverage for each partition during an outage.

Both commands build the Phase 9 baseline from `git archive a8d89e1` and compare it with the working tree. Run from the repository root with Git history, dependencies and Docker Compose available. Each leg uses fresh disposable Postgres and Redis services and ignores the app's .env.

## Skewed burst traffic

Run `npm run benchmark:phase10` with ports 23456, 33457, 55434 and 56381 free. The simulator sends 300 orders over 120 seconds in bursts of eight, with 200 capacity-two riders, five restaurants and seed 42. Both legs use weighted matching, a 250 ms batch window, H3 and a synthetic road matrix. The simulator uses accelerated trips, a test-only 3000 km/h GPS limit, five-second GPS updates and 1.5-second offer polling. Phase 9 uses eight shared slots. Phase 10 uses four per partition in one process. Pickup cells produced a 60/240 offer split.

| Measurement | Phase 9 | Phase 10 |
|---|---:|---:|
| Delivered and verified in SQL | 300 | 300 |
| Unassigned / duplicate / capacity violations | 0 / 0 / 0 | 0 / 0 / 0 |
| Assignment p50 | 1,009 ms | 1,092 ms |
| Assignment p95 | 1,745 ms | 1,770 ms |
| Assignment p99 | 1,926 ms | 1,948 ms |
| Assignment max | 2,187 ms | 2,076 ms |
| READY to offer p95 | 392.53 ms | 476.30 ms |
| Offers using batch plans | 296 / 300 | 267 / 300 |
| Offers using road estimates | 299 | 300 |
| Distinct riders offered work | 142 | 144 |
| Mean pickup distance | 0.348 km | 0.354 km |
| READY to pickup p95 | 5.263 s | 5.531 s |
| Mean READY to delivery | 13.564 s | 13.781 s |
| Deliveries per second across run | 2.252 | 2.267 |
| Published outbox events / pending / retries | 2,700 / 0 / 0 | 2,700 / 0 / 0 |

Both tracking probes saw a snapshot, locations and delivery. Both runs had zero failed requests, zero load mismatches over 68 database samples, and zero final rider load. No busy riders received offers. The larger fleet did not stress combined trips. This single local pair ran on a shared host alongside development and regression work. The timed build included queue routing, GPS counters and invariant sweeps. It preceded the dashboard and did not measure dashboard reads. The small difference in completion throughput cannot establish a speedup. The synthetic road fixture cannot establish real ETA accuracy.

## Worker outage and boundary traffic

Run `npm run benchmark:zones` with ports 25435 and 26382 free. Both legs start two four-slot consumers, close one before enqueueing, wait 1.5 seconds after enqueueing and start its replacement. The 25 riders each have one slot and all sit in the same resolution 8 H3 cell. Five orders originate in that cell. The other 20 originate across the cell boundary in the stopped partition. Sweepers and external routing are disabled.

| Observation | Phase 9 shared | Phase 10 dedicated |
|---|---:|---:|
| Offers before replacement | 25 | 5 |
| Cross-boundary offers before replacement | 20 | 0 |
| Time to clear remaining backlog after restart | Already clear | 283 ms |
| Final offers / distinct orders / distinct riders | 25 / 25 / 25 | 25 / 25 / 25 |
| Final cross-boundary offers | 20 | 20 |

The script polls every 20 ms after restart. Phase 9's first post-restart query took 11 ms and found no work left. This measures a controlled consumer outage and queued offer recovery. It does not test killing a worker mid-transaction, automatic process restart or delivery completion. A healthy worker in another dedicated partition cannot take over a stopped queue. Keep a redundant consumer for each partition or an all-zone fallback. See [rollout and monitoring](DISPATCH_ROADMAP.md#implementation-and-rollout).

These runs show no outbox backlog at completion. They do not establish a requirement for Kafka. Reassess using sustained GPS backlog, retention and independent replay requirements.
