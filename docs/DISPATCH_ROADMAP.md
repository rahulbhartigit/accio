# Dispatch implementation plan, phases 6–10

The original [hackathon roadmap](ROADMAP.md) covers the initial backend. This plan extends that work. Only Phase 6 is implemented. The baseline remains available for evaluation and rollback.

## Phase 6 — Intelligent allocation

The order must be paid and reach `READY` through the existing state machine. The worker issues one offer at a time. The rider still has to accept it.

1. Apply migration `004_dispatch_scoring.sql`. It adds idle tracking, an index for recent offer outcomes and a JSON decision on each new offer. Existing offers remain valid.
2. Choose `DISPATCH_STRATEGY=weighted_greedy` (default) or `nearest_available` (distance baseline). In Compose, change the setting in `.env` and recreate the worker with `docker compose up -d --build worker`. Set it on the API too if using the embedded worker outside Compose. No schema downgrade is needed to revert to distance ranking.
3. Look up fresh riders in Redis and read load, capacity, recent outcomes and active stops in one PostgreSQL query for weighted matching. Compute scores locally. No external routing request runs inside a database transaction.
4. Lock the highest-ranked eligible rider using `SKIP LOCKED`. Recheck capacity and previous offers in the current round. Commit the reservation, offer, decision and order update together. Preserve the [retry, expiry and cancellation rules](DISPATCH_DESIGN.md).
5. Compare both modes using [the benchmark](DISPATCH_BENCHMARK.md). Test full capacity, partial load, competing workers, eligibility across a radius boundary, fairness, offline time, smoothing and release paths. Require zero duplicate assignments and zero capacity violations.

### Search and selection

The baseline searches 3, 6, 10 and 15 km, moving one step every two attempts. Weighted dispatch fetches one extra step in the same GEO query, capped at the last radius. It considers idle riders from that extra area only if there is no eligible idle rider inside the current radius. Full riders, stale positions and previously offered riders in the round do not set the ETA threshold.

With `DISPATCH_PREFER_IDLE=true`, compare idle pickups with the fastest eligible pickup. An idle rider within `DISPATCH_IDLE_ETA_TOLERANCE_MIN` (default 3 minutes) gets priority. Within this group, riders waiting 15 minutes or longer go first, longest wait first. Remaining preferred riders compete on cost. Next come busy riders with spare capacity, then idle riders outside the ETA budget. Setting the preference to false disables these priority tiers. Workload and idle time still affect the score unless their weights are zero.

For example, at 25 km/h and a 1.3 distance multiplier, a busy rider at 2.9 km is about 9.0 minutes away and an idle rider at 3.1 km is about 9.7 minutes away. The idle rider wins. At 4.5 km the idle rider needs about 14 minutes and the busy rider wins if eligible.

### Scoring version 1

Lower cost wins within a tier. Divide the weighted sum by the sum of weights. Each weight must be between 0 and 1 and at least one must be positive. Factor values are clamped to 0–1. Break equal costs by faster ETA, longer idle time, then rider UUID.

| Setting | Default | Cost factor |
|---|---:|---|
| `DISPATCH_WEIGHT_ETA` | 0.35 | Pickup minutes / 15, using the existing Haversine distance, 1.3 multiplier and configured average speed |
| `DISPATCH_WEIGHT_LOAD` | 0.25 | Reserved slots / capacity, counting outstanding offers |
| `DISPATCH_WEIGHT_DETOUR` | 0.15 | Largest extra travel time to any existing next stop via the proposed pickup, divided by 5 minutes |
| `DISPATCH_WEIGHT_IDLE` | 0.10 | 1 minus the fraction of 15 minutes spent continuously online and free |
| `DISPATCH_WEIGHT_ACCEPTANCE` | 0.10 | 1 minus (4 + accepts) / (5 + outcomes) over the last 50 accepted, declined or expired offers |
| `DISPATCH_WEIGHT_FRESHNESS` | 0.05 | Heartbeat age / offline threshold |

Idle time begins at the later of the last transition to zero load and the current online session start. A Redis session key expires after a heartbeat gap. A missing key earns zero idle credit. New riders have an acceptance prior of 80%. Cancelled and pending offers do not affect that history.

For a rider already assigned a delivery, the next stop is its restaurant before pickup and its customer after pickup. Pending offers affect load only. The detour signal is a heuristic. It does not enforce delivery deadlines, model traffic or optimize a full route. Ranking is a snapshot and may change during competing claims. Capacity is enforced at reservation. Long-idle priority is bounded by ETA and eligibility, so it cannot guarantee every rider an order.

Inspect decisions in PostgreSQL without changing public rider responses.

```sql
SELECT order_id, rider_id, distance_km, allocation_decision
FROM offers WHERE allocation_decision IS NOT NULL
ORDER BY created_at DESC LIMIT 10;
```

## Phase 7 — Geospatial intelligence

1. Validate session sequence, timestamps, accuracy and implied movement atomically before accepting GPS updates. Rejected packets must leave the last valid heartbeat and position unchanged.
2. Add an optional H3 index with city and cell membership. Update old and new cells together and search adjacent cells across borders. Retain Redis GEO and exact distance checks as the reference.
3. Shortlist by distance and load, then request road travel times outside row locks. Bound timeouts, cache estimates and fall back to the current estimator during outages. Revalidate candidates before reservation.
4. Add hard detour and food-wait budgets for combined trips. Test late packets, GPS jumps, boundary crossings, road barriers, provider failures and delivery deadline violations. Compare pickup prediction error and search latency against Phase 6.

## Phase 8 — Reliability and recovery

1. Add an outbox in the domain transaction, publish with retries and deduplicate by event ID and aggregate version. Move sampled GPS history to Redis Streams with acknowledgement after database commit.
2. Add an offline grace period and watchdog. Before pickup, lock the order, rider and offer, retire the old acceptance with a historical state, release exactly one slot, revoke tracking access and redispatch. After pickup, alert support and inform the customer. Preserve custody.
3. Detect trimmed SSE history and send a current snapshot before continuing. Rebuild location indexes from valid pings.
4. Test crashes before and after publish, redelivery, Redis restart, expired replay cursors and pickup racing reassignment. Confirm exactly one current assignment and no stale rider location disclosure.

## Phase 9 — Advanced matching

1. Add a configurable 250–500 ms batch window for busy periods. Keep low-volume traffic on weighted greedy. Prioritize aging orders and maximize feasible matches before minimizing total cost.
2. Evaluate min-cost flow with capacity limits and validate the combined itinerary before claiming slots. Retry conflicts with fresh data. Precompute candidates during preparation while keeping actual offers gated on `READY` for evaluation.
3. Add shortage-aware customer ETAs, escalation and simulated incentives. Test competing orders, insufficient supply and prep prediction errors. Compare tail wait time, pickup time, detours and throughput with Phase 6.

## Phase 10 — Operations and scale

1. Export assignment latency histograms, unassigned age, offers per order, utilization, acceptance rate, fairness, GPS rejection, queue lag, outbox lag and invariant violations. Alert on any duplicate assignment or capacity violation.
2. Build operations dashboards and H3 supply and demand maps. Partition workers by city and zone with neighboring search and one authoritative reservation per order. Allow authorized support users to inspect recorded decisions.
3. Benchmark skewed zones, boundary traffic, failover and larger fleets. Introduce Kafka only if measured retention, replay or consumer throughput requirements justify it. Verify recovery and privacy before enabling each rollout.
