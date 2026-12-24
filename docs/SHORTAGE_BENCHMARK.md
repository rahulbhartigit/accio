# Dispatch under rider shortage

**Median first-pass time for 1,000 orders fell from 16.208 s to 3.179 s (80.4% less time, 5.1× throughput).** Both versions reserved all 200 slots and scheduled 800 retries in each of three runs. Every leg passed the checks for duplicates, capacity and load consistency.

## Local measurements

| Orders / riders | Offers / retries | Phase 11 median | Updated median | Change in time |
|---|---|---:|---:|---:|
| 300 / 200 | 300 / 0 | 2.423 s | 2.465 s | +1.7% |
| 500 / 100 | 200 / 300 | 7.063 s | 3.140 s | −55.5% |
| 1,000 / 100 | 200 / 800 | 16.208 s | 3.179 s | −80.4% |

| 1,000-order pair | Run first | Phase 11 total | Updated total | Phase 11 last 800 | Updated last 800 |
|---|---|---:|---:|---:|---:|
| 1 | Phase 11 | 16.440 s | 3.074 s | 15.388 s | 2.504 s |
| 2 | Updated | 16.048 s | 3.179 s | 15.006 s | 2.436 s |
| 3 | Phase 11 | 16.208 s | 5.920 s | 15.165 s | 4.822 s |

The median time for the last 800 orders fell from 15.165 s to 2.504 s. Phase 11 serialized every unmatched search. The [updated scheduler](DISPATCH_ROADMAP.md#shortage-handling-after-phase-11) overlaps independent searches and avoids empty hint and claim queries. These changes were measured together. The original single-run Phase 10 versus Phase 11 gap alone cannot establish a cause.

Variation was substantial in the third updated run. Even the slowest updated run finished ahead of the fastest baseline here. At 300 orders the ranges overlapped (2.416–2.635 s versus 2.417–2.503 s), with no demonstrated improvement. A single dense neighborhood retains ordered fallback processing and should not be expected to reproduce the five-neighborhood speedup. This comparison does not estimate sustained production throughput, delivery time or how quickly waiting orders get a rider.

## Reproduction

Run `npm run benchmark:shortage` from a Git checkout containing Phase 11 commit `4215c0a`. Install dependencies first and leave ports 25435 and 26382 free. The command builds the baseline and working tree once, then runs three pairs in baseline/fix, fix/baseline, baseline/fix order. Each leg gets disposable Docker Postgres and Redis instances. The runner ignores the application .env.

Each leg repeats the first three [Phase 11 stress scenarios](PHASE11_BENCHMARK.md#extreme-demand-and-capacity) in order. Earlier scenarios remain in separate locations. The 1,000-order scenario distributes paid READY orders across five neighborhoods with 20 riders each. Each rider has two slots. The worker receives batches of eight. All 125 windows fill immediately, so the adaptive timer does not explain this workload's latency. No rider accepts or releases a reservation. Road routing, HTTP, queue consumers and background sweeps are outside the timed path.

The total starts at the first submission and ends when all first-pass dispatch jobs finish. It includes publication and scheduling, excludes seeding and final reconciliation, and measures no customer deliveries. For the 1,000-order case, `shortageMs` starts after the first 200 submissions finish and covers the remaining 800. The shortage split assumes evenly distributed demand and capacity in this fixture.
