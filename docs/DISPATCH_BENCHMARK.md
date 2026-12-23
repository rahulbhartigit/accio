# Phase 6 dispatch benchmark

See [Phase 7 versus Phase 6](PHASE7_BENCHMARK.md) for the subsequent comparison.

Run `npm run benchmark:dispatch` from the repository root with dependencies installed, Docker Compose, curl and ports 23456, 55434 and 56381 available. Allow about five minutes. The runner builds once, starts the API and worker, exercises the original distance policy and then repeats for [weighted allocation](DISPATCH_ROADMAP.md). Both policies use the same build and record decisions. Each gets a fresh disposable PostgreSQL 16 and Redis 7 stack. The script bypasses the application .env and removes its own containers after each run.

## Workload and interpretation

- 300 orders spaced over 120 seconds, 100 riders with capacity two, seed 42 for per-rider idle movement. The runner allows outstanding deliveries to drain. The integration suite separately exercises a simultaneous 300-order burst with only 200 slots.
- Assignment latency runs from sending READY to receiving a successful accept response. It includes inbox polling every 1.5 seconds. It cannot isolate worker CPU cost.
- A busy offer reserves a slot on a rider whose load was already positive under the database lock. Distance is the straight-line rider-to-pickup distance at offer time. Pickup and delivery times use database timestamps relative to READY.
- All simulated riders accept. Each serves trips in order, advancing to pickup, halfway and delivery on five-second GPS ticks regardless of distance. This favors spreading work across riders. The simulation does not measure real road travel, refusal patterns or 15-minute idle priority.
- One paired run on a shared local machine. Scheduling, IDs and rider trajectories can vary. Repeat with alternating strategy order and realistic GPS traces before treating any timing difference as a production improvement.

## Local results

| Metric | Nearest available | Weighted greedy |
|---|---:|---:|
| Delivered | 300/300 | 300/300 |
| Offers | 300 | 300 |
| Distinct riders receiving offers | 50 | 100 |
| Offers to already busy riders | 250 | 0 |
| Mean pickup distance | 40 m | 420 m |
| Assignment p50 | 743 ms | 723 ms |
| Assignment p95 | 1,392 ms | 1,424 ms |
| Assignment p99 | 1,473 ms | 1,500 ms |
| Assignment max | 1,499 ms | 1,512 ms |
| Mean READY to pickup | 11.849 s | 3.895 s |
| Mean READY to delivery | 21.850 s | 13.896 s |
| Double assignments / capacity violations | 0 / 0 | 0 / 0 |
| Load mismatches / final reserved slots | 0 / 0 | 0 / 0 |

Weighted dispatch used the whole fleet and avoided queueing work behind an existing trip. The cost was 380 m more mean pickup distance. Assignment p95 rose by 32 ms. Both runs passed the tracking check and database reconciliation. The simulated 7.954 s delivery improvement reflects the FIFO movement model. Validate the distance tradeoff with Phase 7 road ETAs before predicting customer savings.

For a quick runner check, use `BENCH_ORDERS=10 BENCH_DURATION_SEC=4 npm run benchmark:dispatch`. The table uses the full defaults. Both full simulator summaries and SQL reports completed before an edit to the running script caused a shell error after teardown. The final runner then completed the short paired check with exit code zero.
