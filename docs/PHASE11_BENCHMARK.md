# Phase 11 dispatch measurements

Follow-up — the [shortage benchmark](SHORTAGE_BENCHMARK.md) compares this release with independent fallback searches in disjoint areas. Those results use the committed Phase 11 baseline.

**Rider acceptance was faster in both local comparisons.** Under bursts, p95 assignment fell from 1,706 to 518 ms (69.6%). The corresponding offer timestamp moved later by 36 ms. Use streaming to reduce time waiting for the rider client to notice an offer. These runs do not establish that the matching solver got faster.

## End-to-end comparisons

Run from the checkout with dependencies, Docker Compose, Git history and ports 23456, 33457, 55434 and 56381 free. Each leg gets disposable Postgres and Redis instances. The baseline is Phase 10 commit `4c57ffd` built against the patched dependencies with the two admin schema adjustments in `scripts/prepare-baseline.sh`.

```sh
npm run benchmark:phase11
BENCH_ORDERS=60 BENCH_RIDERS=40 BENCH_DURATION_SEC=30 BENCH_BURST_SIZE=1 npm run benchmark:phase11
```

The first run submitted 300 orders over 120 s in bursts of eight to 200 riders. The second submitted one order every 500 ms to 40 riders. Both used seed 42, capacity two, one queue, eight worker slots, a 250 ms maximum window, H3, weighted matching, the same synthetic road matrix and accelerated simulated trips. The test-only GPS speed ceiling was 3,000 km/h. Phase 10 polled every 1.5 s with its original window. Phase 11 used SSE and adaptive windows. Simulated riders accept immediately when they see an offer.

| Measure | Burst Phase 10 | Burst Phase 11 | Steady Phase 10 | Steady Phase 11 |
|---|---:|---:|---:|---:|
| Delivered and verified | 300 | 300 | 60 | 60 |
| Assignment p50 (ms) | 1,033 | 274 | 807 | 74 |
| Assignment p95 (ms) | 1,706 | 518 | 1,468 | 91 |
| Assignment p99 (ms) | 1,901 | 1,084 | 1,571 | 216 |
| READY to offer timestamp p95 (ms) | 404.78 | 440.56 | 40.99 | 40.35 |
| Offers using a batch plan | 297 | 284 | 0 | 0 |
| Offers to busy riders | 0 | 0 | 9 | 8 |
| Mean pickup distance (m) | 347 | 349 | 329 | 342 |
| Offer polling GETs | 17,717 | 0 | 1,392 | 0 |
| Rider SSE connections | 0 | 200 | 0 | 40 |

All four legs had zero unassigned orders, duplicate assignments, capacity violations and request failures. Tracking and SQL reconciliation passed. Both SSE legs had zero polling fallbacks. Open connections still consume resources and trigger periodic reconciliation reads. Assignment measures the simulator's READY request to acceptance response. The offer metric uses the database creation timestamp, which can precede commit.

This is one pair per workload on a shared host alongside other tests and builds. The two interventions were measured together. No human reaction time, mobile networks or real traffic were modeled. The burst build preceded final stream cleanup, routing snap validation, simulator stall detection and worker shutdown fixes. The Phase 10 burst worker logged a database pool shutdown error during teardown after reconciliation. The new worker waits for any active sweep. The steady pair ran after these changes.

## Extreme demand and capacity

Run `npm run benchmark:stress` with ports 25435 and 26382 free. The runner bulk-seeds paid READY orders and divides riders into independent groups of 20, with pickups round-robin across groups. It uses the real matching window, dispatch transactions, Redis GEO, outbox and retry scheduling in full batches of eight. The last partial batch flushes on its deadline. It bypasses the HTTP server and queue consumers. There are no acceptances, movements, releases, retries executed or background sweeps. Offers and rider freshness last one hour for this test. Road routing is disabled. Within each leg earlier scenarios remain in separate locations.

| Orders | Riders | Offers in both | Waiting for retry in both | Phase 10 seconds | Phase 11 seconds |
|---:|---:|---:|---:|---:|---:|
| 300 | 200 | 300 | 0 | 1.603 | 1.517 |
| 500 | 100 | 200 | 300 | 5.481 | 5.121 |
| 1,000 | 100 | 200 | 800 | 13.396 | 16.723 |
| 2,000 | 500 | 1,000 | 1,000 | 24.349 | 21.337 |
| 10,000 | 2,000 | 4,000 | 6,000 | 118.952 | 105.865 |

The script asserts full use of feasible slots, a retry deadline and shortage flag for every remaining order, and zero duplicate commitments, over-capacity riders or load mismatches. Both versions passed every scenario. The largest Phase 11 run processed about 94 first-pass decisions per second. Throughput varied in both directions. Full batches flush immediately in both versions, so this workload measures capacity correctness under overload and cannot isolate adaptive timing. These numbers do not predict sustained delivery throughput or time to clear a backlog.

## Real road verification

Follow the [local OSRM instructions](DISPATCH_ROADMAP.md#local-driving-times). The separate live integration test used OSRM 5.25.0 with the car profile and the Monaco OpenStreetMap extract from Geofabrik. The graph returned inbound driving estimates of 93.3 and 192.4 seconds to the same pickup. The ranker selected the shorter travel time, and the out-of-region pickup produced no usable road estimate. Map updates can change these values. The test checks valid ranking and coverage rather than exact timestamps. This verifies routing integration, not ETA accuracy in another region. No user locations were sent to an external routing service.
