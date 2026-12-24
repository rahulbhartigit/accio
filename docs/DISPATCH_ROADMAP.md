# Dispatch implementation plan, phases 6–11

The original [hackathon roadmap](ROADMAP.md) covers the initial backend. This plan extends that work. Phases 6–11 are implemented. The baseline remains available for evaluation and rollback.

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

For a rider already assigned a delivery, the next stop is its restaurant before pickup and its customer after pickup. In Phase 6 pending offers affected load only. Phase 7 includes their pickup stops. The detour signal is a heuristic. It does not enforce delivery deadlines, model traffic or optimize a full route. Ranking is a snapshot and may change during competing claims. Capacity is enforced at reservation. Long-idle priority is bounded by ETA and eligibility, so it cannot guarantee every rider an order.

Inspect decisions in PostgreSQL without changing public rider responses.

```sql
SELECT order_id, rider_id, distance_km, allocation_decision
FROM offers WHERE allocation_decision IS NOT NULL
ORDER BY created_at DESC LIMIT 10;
```

## Phase 7 — Geospatial intelligence

Implemented on top of Phase 6. No PostgreSQL schema changes. See [benchmark and interpretation](PHASE7_BENCHMARK.md).

### GPS acceptance and search

- A single Redis Lua call validates a location before updating the position hash, global GEO, heartbeat, online session and H3 indexes. Invalid pings return HTTP 400 without changing those keys, extending the session, queuing history or emitting tracking events. The [API contract](API_CONTRACT.md) describes the optional fields.
- Explicit fix times must increase and be within one offline threshold in the past (60 seconds by default) or five seconds in the future. Sequence checking starts with the first numbered fix and resets on heartbeat expiry. Clients without timestamps use server time. A supplied accuracy above `GPS_MAX_ACCURACY_M=100` or speed above `GPS_MAX_SPEED_KMH=120` fails validation. The movement limit allows 30 m of jitter plus the configured speed times elapsed fix time. Eval seeding establishes a position but leaves the first real fix free to establish a movement baseline.
- With `H3_ENABLED=true`, maintain a resolution 7 cell per rider under `H3_CITY=default`. This is a deployment namespace. Use the same value on the API and worker. Moving riders leave the old cell atomically. Stale pruning checks last seen again before removing membership.
- Search cells overlapping a conservative bounding box. Run Redis GEO radius checks inside each cell and merge by distance before heartbeat filtering. Use global GEO if city coverage counts differ, the cell search is empty, the radius exceeds 20 km, the center is above 70 degrees absolute latitude or the box crosses the date line. Disabling H3 also selects global GEO. The city namespace does not partition order ownership.

### Road times and combined trips

1. Leave `OSRM_URL` empty for the Phase 6 distance model. To use road times set the worker's URL to a trusted OSRM server root reachable from the worker. The driving Table request sends rider, pickup and existing next-stop coordinates, potentially including customer destinations. Use an approved private endpoint and restrict access to its logs. The local benchmark never sends coordinates to an external service.
2. Preview eligible riders outside any database transaction. Sort by distance in km plus 0.5 per reserved slot. Keep up to `OSRM_SHORTLIST=12` including an idle alternative where available. Bound the matrix to 100 points. Cache complete estimates per worker for 30 seconds, up to 4096 entries. `OSRM_TIMEOUT_MS=300` bounds the request.
3. Refresh candidates after routing. Discard stale estimates for moved riders or changed stops. Prefer complete road estimates, keeping distance candidates as fallback for missing results, provider errors or contention. Re-read order state, history and stops under the order lock. Claim only riders whose load still matches the scoring snapshot. The existing offer and capacity invariants remain in force.
4. For each busy rider model inserting the proposed pickup before each existing next stop. Include pending offers and accepted trips. Reject if any additional travel exceeds `DISPATCH_MAX_DETOUR_MIN=5` or if the proposed or an existing uncollected meal would wait more than `DISPATCH_MAX_FOOD_WAIT_MIN=20` from READY to estimated collection. An idle rider can still rescue an overdue order. These are hard filters on estimated next stops, not a full itinerary guarantee.
5. Version 2 decisions record the selected source (`road` or `distance`), projected food wait, detour, score and reservation load in `offers.allocation_decision`. Routing affects weighted dispatch only. SSE tracking retains its existing smoothed distance model.

Rebuild with `docker compose up -d --build api worker`. Set `H3_ENABLED=false` and clear `OSRM_URL` to use global GEO and local estimates while retaining GPS and trip safeguards. To reproduce the original Phase 6 behavior use commit `c20f665`.

## Phase 8 — Reliability and recovery

Implemented in migration 005 and the API and worker. Rebuild together with `docker compose up -d --build api worker`. The migration adds an enum value and new tables and columns. Apply it before starting the new processes. Stop older workers before rollout to avoid concurrent drains of the legacy history list. See [the paired benchmark and recovery tests](PHASE8_BENCHMARK.md).

### Order events

- Status changes, successful payment events and offer lifecycle changes write to `order_outbox` in the same transaction as the order update. Each row carries an identity, order version, kind and payload. The API or worker attempts delivery after commit. The worker sweeper retries later if needed.
- Each pass leases the oldest pending event per order across up to 32 orders, for at most ten passes. SQL locks are released before publishing. A crashed publisher loses its lease after 30 seconds. Failures retry with exponential backoff from 2 seconds to 5 minutes. Successful rows are eligible for pruning after 48 hours.
- Redis Lua checks the last (version, event ID) pair per order before stream append and Pub/Sub delivery. Two events such as offer acceptance and assignment can share a version. Retried BullMQ jobs use deterministic IDs and still pass through the original order and offer guards. Retry deadlines and the database sweeper remain the fallback for lost jobs.
- Delivery is at least once. The Redis deduplication marker expires after two hours. Consumers retaining events longer should deduplicate by order and event ID. Already published streams are ephemeral. Reconnect using a snapshot after Redis loss. GPS events stay on the live tracking path.

### Rider dropout

1. Each worker sweep checks up to 200 least recently checked active assignments. The normal heartbeat cutoff is 60 seconds. First observation of an absent or stale heartbeat starts a separate PostgreSQL grace period (`RIDER_DROPOUT_GRACE_SECONDS=60`). A fresh heartbeat clears it. These intervals plus scheduling determine the actual delay.
2. For READY orders after grace, lock order then rider, check heartbeat again, retire the accepted offer as `REASSIGNED`, release one slot and clear assignment and ETA. The worker searches again in the same round so the previous rider is excluded. The old rider loses order access. Delivery of GPS events checks both current rider ID and assignment time.
3. For PICKED_UP orders retain custody and load. Create one open delivery alert, publish a status event with `support_alert=true`, and expose the alert to admins. Delivery or cancellation resolves it. This is an internal support queue without an external paging integration.

### GPS history and tracking

The API appends UUID-tagged samples to `loc:history:stream`. A worker reads up to 500 samples and writes history plus newer rider snapshots in one SQL statement. It acknowledges by deleting those entries only after commit. Replays hit the sample UUID uniqueness constraint. The worker converts remaining Phase 7 list items to stream entries atomically. Malformed entries leave a diagnostic stream ID. Redis persistence still determines survival of samples that have not reached PostgreSQL.

Subscribe before replay. If a supplied SSE cursor is absent, invalid, trimmed or ahead of the stream, send a current snapshot and resume buffered updates. Recheck GPS authorization for both replay and live fanout. New valid fixes repopulate Redis indexes after loss.

## Phase 9 — Advanced matching

Implemented in migration 006 and the worker. Run `docker compose up -d --build api worker` for local rollout. See the [Phase 8 comparison](PHASE9_BENCHMARK.md) for normal bursts and a constrained-supply case.

### Matching windows

Phase 10 and earlier use the following timing. [Phase 11](#adaptive-matching) makes the window adaptive by default. The weighted strategy uses worker-local windows. A cold arrival waits 10 ms for a second order. During bursts the window closes at `DISPATCH_BATCH_WINDOW_MS` (250 by default, 250–500 allowed) or when the group fills. Its limit is the smaller of worker concurrency and 32. Each BullMQ job remains active until the group finishes. A singleton uses greedy dispatch. Set `DISPATCH_BATCH_ENABLED=false` to bypass grouping. Concurrency one and `nearest_available` also bypass grouping.

1. Deduplicate order IDs. Preview only paid, due, unassigned READY orders without a live offer. Read fresh positions, previous offers, workload and route estimates with the Phase 7 search and filters.
2. Build a flow graph with one unit per order and one outlet per free rider slot. Repeated shortest augmenting paths can move an earlier match onto an alternate rider. Maximize the number of matches in the preview graph, then minimize total cost. Costs use the Phase 6 score and priority tiers, prefer complete road estimates, and add 20 units per extra slot. Every full 30 seconds waiting reduces order cost by 100 to favor aging orders under scarcity.
3. Recheck payment, order version, offer round, load and eligibility during the normal transactional claim. Process different riders concurrently and serialize proposed reservations for each rider. Refresh the search for conflicting or unmatched orders after the first pass. Decisions record `matching`, `batchSize`, `incentivePoints` and the selected score in version 3.
4. For combined trips keep Phase 7 next-stop limits. Additionally model the proposed pickup first, other uncollected meals oldest first, then remaining deliveries by deadline. Try each insertion position for the new delivery. Reject combinations exceeding the food wait or detour budget. This extra check uses the local distance estimator. The plan is optimal for the initial graph only. Independent workers, changing positions and incompatible trip combinations can change the final matches.

### Preparation and shortage

- Every sweep considers up to 16 paid ACCEPTED orders whose restaurant prep estimate puts them within `DISPATCH_PREP_LOOKAHEAD_MIN` (default 3) of completion, including overdue predictions. Refresh at most every 20 seconds. Warm route estimates and cache a preferred rider for 30 seconds. At READY a valid hint can break close ties (0.005 score units). Early orders can skip preparation entirely. Late orders never reserve on a timer.
- A supply miss adds one estimated minute and five simulated incentive points. At escalation each miss adds five minutes and 20 points. Cap at 30 minutes and 100 points. Lock contention by itself earns no points or shortage delay. Normal retry deadlines remain authoritative.
- Persist the delay and ETA, publish status changes through the outbox and use the same delay in SSE snapshots and support ETA responses. Authorized riders see optional points via order details while the offer is active. Acceptance clears the temporary values. The allocation decision retains the quoted points. There is no payout or modification to payment totals.

## Phase 10 — Operations and scale

1. Export assignment latency histograms, unassigned age, offers per order, utilization, acceptance rate, fairness, GPS rejection, queue lag, outbox lag and invariant violations. Alert on any duplicate assignment or capacity violation.
2. Build operations dashboards and H3 supply and demand maps. Partition workers by city and zone with neighboring search and one authoritative reservation per order. Allow authorized support users to inspect recorded decisions.
3. Benchmark skewed zones, boundary traffic, failover and larger fleets. Introduce Kafka only if measured retention, replay or consumer throughput requirements justify it. Verify recovery and privacy before enabling each rollout.

### Implementation and rollout

Phase 10 adds the [operations API](API_CONTRACT.md#dispatch-operations) and a manual-refresh dashboard at `/ops`. Use an existing admin token over HTTPS in deployment. Watch lag by queue, open the map to compare free slots with unassigned orders and inspect an order UUID for the recorded offer sequence. The dashboard loads no third-party scripts or map tiles. A cell with one rider can still reveal approximate location. Restrict access to trusted operations staff.

- Keep one shared queue by default. The [paired benchmarks](PHASE10_BENCHMARK.md) test two partitions, uneven demand and a stopped consumer. Enable partitions when isolation is worth the extra backlog risk. No database migration is required.
- Use one Postgres and Redis namespace per city deployment. Set the same `H3_CITY` and `DISPATCH_ZONES` (1–16) on **all** producers, relays and workers. The city name alone does not isolate orders, GPS indexes, timeouts or sweeps. Avoid mixing cities in one database.
- Default `DISPATCH_WORKER_ZONE=-1` consumes all queues. Concurrency splits across partitions with a minimum of one per queue. Choose a zero-based index for a dedicated worker. Provision redundant consumers for every partition or keep an all-zone worker as a fallback. Each process also handles shared timeout jobs and runs recovery. More workers increase sweeper and database load.
- To change the queue layout, pause intake, drain old jobs including delayed retries, stop old producers and consumers, then deploy the new configuration together. Confirm coverage with a paid test order in each partition and verify the dashboard shows no growing backlog. To revert, follow the same procedure with one zone and the original city. Jobs already in old queues do not migrate automatically.
- Each sweep checks live commitments and accepted offers against order and rider records. Any duplicate, over-capacity rider or load mismatch produces an error log and a Redis stream entry in `ops:incidents:<city>` (approximate max length 100). Route these logs to on-call monitoring. No external pager is configured. Persistent problems repeat each sweep. Investigate before resuming affected dispatch. Checks sample committed state and cannot detect violations that disappear between sweeps.
- Keep Redis Streams and Postgres for now. Revisit Kafka if consumers fall behind retention, replay needs outgrow the existing history window or sustained ingest exceeds the history flusher. The benchmark does not establish a maximum throughput or long-term retention guarantee.

## Phase 11 — Faster rider notification and load testing

See [paired results and limitations](PHASE11_BENCHMARK.md) and the [rider stream contract](API_CONTRACT.md#rider-offer-stream).

### Rider notifications

The outbox relay atomically publishes a rider-specific Redis invalidation with its existing deduplicated tracking publication. No GPS or offer details travel in the invalidation. The API subscribes before reading Postgres and coalesces concurrent refreshes. Creation, acceptance, decline, expiry and cancellation trigger refreshes. A periodic read reconciles missed notifications and expiry. Only changed snapshots carry a body after the initial frame. Stream connections share the existing subscription hub and SSE limits. A slow reader is disconnected on backpressure. Token expiry is checked before each write. At the default heartbeat, 1,500 steady connections add roughly 100 inbox reads per second even without changes. Measure this before scaling out.

Deploy API and workers together to receive prompt invalidations. Old clients can continue polling. The simulator opts into push with `--stream-offers` and falls back to 1.5-second polling after disconnect, a failed handshake or a stalled feed. A 10-second opening timeout and 22-second idle timeout assume the default 15-second heartbeat. Check `stream_fallbacks` before comparing results.

### Adaptive matching

Each worker queue tracks consecutive interarrival gaps. A gap at least as long as `DISPATCH_BATCH_WINDOW_MS` resets pressure. Gaps below 40 ms raise it one level and other gaps lower it one. Levels 0 through 6 give a budget of 5, 10, 20, 40, 80, 160 or 320 ms, capped by the configured window (250 ms default). The deadline is anchored to the first job. Full batches flush immediately. Very small budgets can reduce the number of orders matched together. Compare offer coverage under scarcity before raising or lowering the cap.

Set `DISPATCH_ADAPTIVE_BATCH=false` to restore Phase 10 timing. `DISPATCH_BATCH_ENABLED=false`, distance-only ranking or one slot bypasses the window. Worker shutdown now waits for an in-flight sweep before releasing database connections.

### Local driving times

The worker uses the OSRM Table API on the existing shortlist. When waypoint distances are present, a snap beyond `OSRM_MAX_SNAP_METERS` (200 m by default) invalidates the affected estimate. A missing leg, unavailable service or invalid response retains distance-based fallback. Road durations represent the configured driving profile without live traffic.

For a repeatable small test, download [Monaco from Geofabrik](https://download.geofabrik.de/europe/monaco.html) (map data © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright)). Build the graph from a local extract and run the optional test.

```sh
sh scripts/prepare-osrm.sh /path/to/monaco-latest.osm.pbf
docker compose -p tomato-osrm -f compose.osrm.yml up -d
npm run test:osrm
docker compose -p tomato-osrm -f compose.osrm.yml down
```

The graph lives in ignored `.osrm/` by default. Use a fresh directory to replace it. For the actual fleet, use an extract covering the pickup, rider and dropoff region including boundary roads. The example graph cannot route Delhi. The following starts the worker with the internal URL `http://osrm:5000`. Stop the standalone test server first to free port 5001.

```sh
export OSRM_DATA_DIR="$PWD/.osrm/region"
sh scripts/prepare-osrm.sh /path/to/region.osm.pbf
docker compose -f docker-compose.yml -f compose.osrm.yml -f compose.routing.yml up -d --build --wait
```

The host endpoint is loopback-only on port 5001. Keep graph directories outside Git and Docker build contexts. For an external trusted OSRM server set `OSRM_URL` on the worker instead. Omit the overlays and leave the URL empty to run without routing. No production coordinates were sent to a hosted provider in these tests.

## Shortage handling after Phase 11

The matcher still tries all planned reservations first. Orders with no proposed rider and orders whose plan conflicted then repeat the normal live search. Phase 11 awaited every fallback in sequence, including independent areas. A lock wait, route timeout or slow retry publication could block an entire window.

The worker now compares each fallback pickup to earlier pickups in READY time and ID order. For each earlier pickup within twice the maximum configured search radius, it waits for that fallback to finish. With the default radius steps, pickups at most 30 km apart remain ordered. This conservative bound covers radius expansion and does not depend on H3 partitions or a stale list of riders. A pickup overlapping two earlier searches waits for both. Distances use the same great-circle helper as ETA estimates.

The worker window already bounds concurrency to its available slots and at most 32 jobs. A fully overlapping window remains serial. Separate windows still rely on database locks and unique constraints. The scheduler waits for independent work to settle before propagating a failure to BullMQ. A dependent search cannot jump ahead of a failed predecessor. All retries retain live eligibility, priority, capacity and deadline checks. Empty preview rankings skip the preparation hint lookup, and empty candidate lists skip the rider lock query.

See the [repeated Phase 11 comparison](SHORTAGE_BENCHMARK.md). This change requires no migration or configuration change.
