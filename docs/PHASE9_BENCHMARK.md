# Phase 9 versus Phase 8

Both commands need Git history including Phase 8 commit `7b2f853`, installed dependencies, Node 22, Docker Compose, curl and tar. The runners compile the archive and current checkout, use each version's migrations, bypass the application .env and remove their disposable PostgreSQL and Redis containers. See [matching rules](DISPATCH_ROADMAP.md#phase-9--advanced-matching).

## Constrained supply

Run `npm run benchmark:matching` with ports 25435 and 26382 free. This uses the dispatch services directly with no background retries or road provider. Each of 50 isolated pairs has two orders and two single-slot riders. One rider has already declined the constrained order in this round. Both can serve the flexible order, which is closer to the constrained order's only eligible rider. The runner alternates which order goes first. The greedy baseline processes them in sequence. Phase 9 sees both together.

| First pass | Phase 8 | Phase 9 |
|---|---:|---:|
| Distinct orders offered | 75/100 | 100/100 |
| Riders reserved | 75 | 100 |
| Mean pickup distance among offers | 742 m | 1,001 m |
| Duplicate reservations | 0 | 0 |

The 25 extra offers came from preserving the scarce rider for the constrained order. Pickup distance averages cover different sets of orders. This constructed example tests one specific weakness of greedy matching. It does not estimate how often that situation occurs in production.

## End-to-end burst workload

Run `npm run benchmark:phase9` with ports 23456, 33457, 55434 and 56381 available. The simulator issues 300 orders over 120 seconds in bursts of eight, with a final burst of four. Use `BENCH_BURST_SIZE=1` for steady arrivals. Both versions use the same simulator, 100 riders of capacity two, 5 restaurants, 50 customers, seed 42 for idle movement, H3, eight worker slots and a local synthetic road matrix.

Assignment time runs from READY request to acceptance response including 1.5-second inbox polling. Throughput spans first READY to last delivery, including drain time. Detour is the selected rider's modeled extra next-stop travel time. The simulator advances trips every five seconds regardless of distance and raises the GPS speed ceiling only on the disposable stack. Prep transitions are immediate. Dedicated regression tests cover early and late readiness, forecast staleness, incentives, ETA and conflicting itineraries.

The following is one paired run on a shared development host during builds and tests. The run predates a correction to candidate-count logging and the handling of repeated lock contention at escalation. Neither affects normal successful matches.

| Metric | Phase 8 | Phase 9 |
|---|---:|---:|
| Delivered | 300/300 | 300/300 |
| Min-cost flow offers | 0 | 297 |
| Synthetic road estimates used | 300 | 298 |
| Riders used | 98 | 96 |
| Offers to busy riders | 4 | 0 |
| Mean pickup distance | 394 m | 389 m |
| Assignment p50 | 789 ms | 861 ms |
| Assignment p95 | 1,529 ms | 1,568 ms |
| Assignment p99 | 1,570 ms | 1,681 ms |
| Assignment maximum | 1,709 ms | 1,758 ms |
| READY to offer transaction start p95 | 81.54 ms | 317.89 ms |
| Mean modeled next-stop detour | 0 s | 0 s |
| Mean READY to pickup | 3.582 s | 3.464 s |
| READY to pickup p95 | 5.162 s | 5.198 s |
| Mean READY to delivery | 13.583 s | 13.464 s |
| Deliveries per second including drain | 2.267 | 2.247 |
| Duplicate assignments / capacity violations | 0 / 0 | 0 / 0 |
| Outbox events / pending | 2,700 / 0 | 2,700 / 0 |

Both runs passed tracking and load reconciliation. Phase 9 used the distance fallback twice. The offer transaction began about 236 ms later at p95, close to the configured window. Assignment p95 rose 39 ms and throughput was slightly lower. The small drop in average simulated delivery time does not establish faster real deliveries. The main observed advantage was covering more orders with constrained supply. Measure the fraction of requests competing for the same riders before enabling batching broadly.
