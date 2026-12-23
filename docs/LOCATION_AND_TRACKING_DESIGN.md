# Location Ingestion, Offline Detection, Realtime Tracking & ETA — Tomato Live

## 1. Location Ingestion Path (`POST /api/riders/:id/location`)

1. Authenticate the rider or admin and validate the [GPS fields](API_CONTRACT.md).
2. Validate movement and update GEO, heartbeat, position and H3 membership atomically as described in [Phase 7](DISPATCH_ROADMAP.md#phase-7--geospatial-intelligence).
3. **Active order fan-out:**
   - Cache active order IDs for 60 seconds. On a missing key or an active rider ping, read all assigned `READY` and `PICKED_UP` orders using the PostgreSQL rider index. Repair missing or stale IDs and cache an idle result for 15 seconds. Assignment removes the idle marker atomically.
   - A sampled ETA write must still match the rider and order phase. Delivery sets ETA to zero and cancellation clears it. Tracking snapshots and support stop reading rider positions for terminal orders. SSE suppresses location events on terminal reconnect and after the terminal status event.
   - For each active order: recompute ETA, update cached ETA (and persist to `orders.eta_minutes` if changed by >= 0.3 min or every 15s), append to Redis Stream `track:stream:{orderId}` (`XADD ... MAXLEN ~ 100`, `EXPIRE 7200`), and `PUBLISH track:order:{orderId}` the `location` event.
4. **Sampled history persistence (Postgres):**
   - Every 30 seconds by default append a UUID-tagged sample to `loc:history:stream`. The worker acknowledges after SQL commit. See [Phase 8](DISPATCH_ROADMAP.md#phase-8--reliability-and-recovery).
   - Pruning: worker deletes `rider_location_history` rows older than 48h periodically.

## 2. Back-of-Envelope Scale Calculation (Walkthrough Q3: "How do location writes scale?")

Assumptions: every active rider pings once every **5 seconds** (`0.2 req/s` per rider).

| Scenario | Active Riders | HTTP Ping Rate | Redis Pipeline Ops/s (4 cmds/ping) | Sync PG Writes/s (Hot Path) | Sampled PG History Rows/s (30s) |
|---|---:|---:|---:|---:|---:|
| Eval Simulator | 100 | **20 req/s** | 80 ops/s | ~0 (cached active orders) | ~3.3 rows/s (batched) |
| Brief City (50k orders/day, ~1k–2k peak riders) | 2,000 | **400 req/s** | 1,600 ops/s | ~0 | ~67 rows/s (batched) |
| Large City | 10,000 | **2,000 req/s** | 8,000 ops/s | ~0 | ~333 rows/s (batched) |
| Mega Scale | 50,000 | **10,000 req/s** | 40,000 ops/s | ~0 | ~1,667 rows/s (batched) |

**Memory footprint:** Redis `GEO` + `ZSET` + `HASH` ≈ `~500 bytes` per rider -> 50k riders ≈ **25 MB RAM**.

**Walkthrough scaling story (1-minute spoken answer):**
> "Every 5-second rider ping avoids synchronous Postgres writes completely. It hits Redis in a single pipeline — `GEOADD`, `ZADD` for last-seen, and `HSET` for latest metadata — and checks a tiny Redis set of the rider's active orders to know whether to emit an SSE update. At 100 riders that's 20 req/s; even at 10,000 riders it's 2,000 req/s (~8k Redis ops/s, easily handled by one Redis node, ~5 MB RAM). Historical positions are sampled every 30 seconds and batch-inserted by the worker, cutting Postgres write load by 6x–30x in row count and 100x+ in transaction overhead. If we outgrow one Redis node, we shard `riders:geo` by city or H3/geohash cell, put stateless API instances behind a load balancer, and optionally move raw telemetry ingestion to Kafka/Kinesis for analytics while keeping Redis purely for live dispatch."

## 3. Offline Detection (60-Second Silence Cutoff)

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Lazy check at query time (`ZSCORE riders:last_seen`) | Instant accuracy (no lag), zero background race | Doesn't automatically update `riders.is_online` or handle stuck offers | Use as **primary** |
| Periodic sweeper (`ZRANGEBYSCORE riders:last_seen -inf <now-60s>`) | Cleans up `riders:geo`, sets `is_online=false` in Postgres | Up to 5s lag alone | Use as **secondary cleanup** |

**Combined behavior:**
1. **Dispatch query time (authoritative):** any rider with `nowMs - lastSeenMs > 60_000` (or missing from `riders:last_seen`) is immediately excluded from candidate selection — even if the sweeper hasn't run yet.
2. **Worker sweeper (every 5s):** finds riders silent >60s, marks `riders.is_online = FALSE` in Postgres, and removes riders silent >1h from `riders:geo` + `riders:last_seen` to keep memory bounded.
3. **Offline rider with pending `CREATED` offer:** offer naturally expires at 30s (`OFFER_TTL_SECONDS`) and cascades to the next nearest online rider! We do **not** prematurely cancel an offer on a brief 10–20s mobile tunnel blip.
4. The watchdog grants a separate reconnect window, then reassigns before pickup or opens a support alert after pickup.

## 4. Realtime Fan-Out (SSE)

- **Multiplexed subscriber per API process:** `tracking/hub.ts` holds ONE dedicated `ioredis` subscriber connection per API process and a `Map<orderId, Set<ServerResponse>>`.
  - When the first client subscribes to `orderId`, hub runs `SUBSCRIBE track:order:{orderId}`.
  - When the last client disconnects (`req.raw.on('close')`), hub runs `UNSUBSCRIBE track:order:{orderId}` and cleans up the map entry (zero memory/channel leaks!).
  - Supports horizontal scaling to N API instances automatically via Redis Pub/Sub.
- The outbox relay appends and publishes versioned order, payment and offer events atomically. GPS updates use the low-latency publisher. Each SSE connection verifies current assignment before sending GPS.
- **Connection limits & proxy hygiene:**
  - Response headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
  - Heartbeat comment `: ping\n\n` every **15 seconds** keeps ALB/Caddy/NAT connections alive.
  - Cap concurrent SSE sockets per user (e.g., 10) and globally per API node (e.g., 5,000) to protect RAM on `t3.micro`.
- **Reconnect / Resume (`Last-Event-ID`):**
  - Buffer live events before reading history. Replay only if the exact cursor exists. Otherwise send a current snapshot and resume live delivery.

## 5. ETA Algorithm

### Distance Helper
- **Haversine** great-circle distance `d_km`, multiplied by urban road detour factor **`1.3`**.
- Assumed average speed: `RIDER_AVG_SPEED_KMH` = **`25 km/h`** (`0.4167 km/min`).
- Travel minutes = `(d_km * 1.3) / 25 * 60`.

### Phases
| Order State | Rider Assigned? | Formula | `phase` |
|---|---|---|---|
| `PLACED` / `ACCEPTED` | No | `prep_remaining + travel(restaurant -> customer)` | `PREP` |
| `READY` | No | `avg_dispatch_buffer (3 min) + travel(restaurant -> customer)` | `AWAITING_RIDER` |
| `READY` | Yes | `travel(rider -> restaurant) + pickup_buffer (1 min) + travel(restaurant -> customer)` | `TO_RESTAURANT` |
| `PICKED_UP` | Yes | `travel(rider -> customer)` | `TO_CUSTOMER` |
| `DELIVERED` | Yes | `0` | `DELIVERED` |
| `CANCELLED` | Any | `null` | `CANCELLED` |

### Smoothing & Sanity Bounds
- **EMA smoothing:** when a previous `eta_minutes` exists for the same phase: `smoothed = 0.65 * raw + 0.35 * prev`. (Reset smoothing on phase switch `TO_RESTAURANT -> TO_CUSTOMER`.)
- **Monotonic-ish guard:** if the rider's distance to destination decreased since the last ping, clamp `eta = min(smoothed, prev)` so noise never ticks ETA upward while approaching. If the rider genuinely moves *away* (>150m), allow ETA to rise.
- **Hard bounds:** clamp active order ETA to **`[1.0, 120.0]`** minutes, rounded to 1 decimal place. Never negative, never `NaN`, never `Infinity`.
- **Fallback when rider location unavailable:** keep last valid `eta_minutes` and mark `stale_location: true` in tracking payload (do not overwrite with `0` or `NaN`).
