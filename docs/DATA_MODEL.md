# Data Model — Tomato Live

PostgreSQL 16 is the single source of truth for transactional state and correctness invariants. Redis 7 holds high-frequency geospatial telemetry, pub/sub streams, queues, and rate limits.

## 1. PostgreSQL Enums

```sql
CREATE TYPE user_role AS ENUM ('customer', 'restaurant', 'rider', 'admin');

CREATE TYPE order_status AS ENUM (
  'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'
);

CREATE TYPE payment_status AS ENUM (
  'PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'
);

CREATE TYPE dispatch_state AS ENUM (
  'IDLE', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'ESCALATED'
);

CREATE TYPE offer_status AS ENUM (
  'CREATED', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED', 'REASSIGNED'
);

CREATE TYPE delay_reason AS ENUM (
  'NONE', 'PAYMENT_DELAY', 'RESTAURANT_PREP_DELAY', 'NO_RIDER_AVAILABLE', 'RIDER_SLOW', 'OTHER'
);
```

## 2. PostgreSQL Tables

### `users`
Unified auth/actor table. For `restaurant` and `rider` roles, `restaurants.id` and `riders.id` reuse `users.id` (1:1 PK=FK) so `jwt.sub` directly equals the actor ID everywhere.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Matches `jwt.sub` |
| `email` | `TEXT` | `UNIQUE` (nullable for eval actors or synthetic email) | `eval-<uuid>@tomato.local` for eval |
| `password_hash` | `TEXT` | `NOT NULL` | `scrypt` salt:hash |
| `name` | `TEXT` | `NOT NULL` | Display name |
| `role` | `user_role` | `NOT NULL` | `customer`/`restaurant`/`rider`/`admin` |
| `default_lat` | `DOUBLE PRECISION` | nullable | Customer default dropoff |
| `default_lng` | `DOUBLE PRECISION` | nullable | Customer default dropoff |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### `restaurants`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | Same ID as owner user |
| `name` | `TEXT` | `NOT NULL` | |
| `lat` | `DOUBLE PRECISION` | `NOT NULL CHECK (lat BETWEEN -90 AND 90)` | Pickup coordinate |
| `lng` | `DOUBLE PRECISION` | `NOT NULL CHECK (lng BETWEEN -180 AND 180)` | Pickup coordinate |
| `prep_eta_minutes` | `INTEGER` | `NOT NULL DEFAULT 10 CHECK (prep_eta_minutes >= 0)` | |
| `is_open` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### `riders`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | Same ID as rider user |
| `capacity` | `INTEGER` | `NOT NULL DEFAULT 2 CHECK (capacity >= 1 AND capacity <= 10)` | Max concurrent reserved + assigned orders |
| `idle_since` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Reset on transition from positive load to zero |
| `active_load` | `INTEGER` | `NOT NULL DEFAULT 0` | **Pending `CREATED` offers + active assigned orders** |
| `last_lat` | `DOUBLE PRECISION` | nullable | Last flushed snapshot |
| `last_lng` | `DOUBLE PRECISION` | nullable | Last flushed snapshot |
| `last_seen_at` | `TIMESTAMPTZ` | nullable | Last flushed ping timestamp (Redis is authoritative) |
| `is_online` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Maintained by ping + sweeper (Redis ZSET is authoritative at query time) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

**Hard DB Invariant:**
```sql
ALTER TABLE riders
  ADD CONSTRAINT chk_riders_load_bounds CHECK (active_load >= 0 AND active_load <= capacity);
```

### `orders`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Exact brief field `id` |
| `customer_id` | `UUID` | `NOT NULL REFERENCES users(id)` | |
| `restaurant_id` | `UUID` | `NOT NULL REFERENCES restaurants(id)` | |
| `assigned_rider_id` | `UUID` | nullable `REFERENCES riders(id)` | **Single column = at most one rider per order** |
| `status` | `order_status` | `NOT NULL DEFAULT 'PLACED'` | Exact brief field `status` |
| `payment_status` | `payment_status` | `NOT NULL DEFAULT 'PENDING'` | Must be `SUCCEEDED` to enter `ACCEPTED` |
| `dispatch_state` | `dispatch_state` | `NOT NULL DEFAULT 'IDLE'` | Keeps `status` strictly within brief enum |
| `total` | `INTEGER` | `NOT NULL CHECK (total >= 0)` | Exact brief field `total` (integer minor units, e.g. cents/paise — see `RISKS_AND_ASSUMPTIONS.md` A1) |
| `currency` | `TEXT` | `NOT NULL DEFAULT 'INR'` | |
| `pickup_lat` | `DOUBLE PRECISION` | `NOT NULL` | Copied from restaurant at creation |
| `pickup_lng` | `DOUBLE PRECISION` | `NOT NULL` | |
| `dropoff_lat` | `DOUBLE PRECISION` | `NOT NULL` | From request or customer default |
| `dropoff_lng` | `DOUBLE PRECISION` | `NOT NULL` | |
| `eta_minutes` | `DOUBLE PRECISION` | nullable | Latest computed ETA |
| `dispatch_attempts` | `INTEGER` | `NOT NULL DEFAULT 0` | Counter for backoff/escalation |
| `dispatch_round` | `INTEGER` | `NOT NULL DEFAULT 1` | Incremented on the first offer after an escalation cooldown |
| `next_dispatch_at` | `TIMESTAMPTZ` | nullable | Earliest dispatch retry. NULL allows an immediate attempt for eligible orders. |
| `cancelled_reason` | `TEXT` | nullable | |
| `cancelled_by` | `UUID` | nullable `REFERENCES users(id)` | |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1` | Optimistic concurrency guard (complement to `FOR UPDATE`) |
| `paid_at` | `TIMESTAMPTZ` | nullable | |
| `accepted_at` | `TIMESTAMPTZ` | nullable | |
| `ready_at` | `TIMESTAMPTZ` | nullable | |
| `assigned_at` | `TIMESTAMPTZ` | nullable | |
| `picked_up_at` | `TIMESTAMPTZ` | nullable | |
| `delivered_at` | `TIMESTAMPTZ` | nullable | |
| `cancelled_at` | `TIMESTAMPTZ` | nullable | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

Indexes:
- `idx_orders_customer_created ON orders (customer_id, created_at DESC)`
- `idx_orders_restaurant_status ON orders (restaurant_id, status)`
- `idx_orders_assigned_active ON orders (assigned_rider_id) WHERE status IN ('READY', 'PICKED_UP')`
- `idx_orders_dispatch_sweep ON orders (status, dispatch_state, ready_at) WHERE status = 'READY' AND assigned_rider_id IS NULL`

### `order_items`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE CASCADE` | |
| `name` | `TEXT` | `NOT NULL` | |
| `quantity` | `INTEGER` | `NOT NULL CHECK (quantity > 0)` | |
| `unit_price` | `INTEGER` | `NOT NULL CHECK (unit_price >= 0)` | Minor units |

### `order_status_history`
Immutable audit trail feeding AI support timelines (`get_order_timeline`) and delay classification.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `BIGSERIAL` | `PRIMARY KEY` | |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE CASCADE` | |
| `from_status` | `order_status` | nullable | `NULL` on initial `PLACED` |
| `to_status` | `order_status` | `NOT NULL` | |
| `actor_id` | `UUID` | nullable `REFERENCES users(id)` | `NULL` for system/webhook |
| `actor_role` | `TEXT` | `NOT NULL` | `customer`/`restaurant`/`rider`/`admin`/`system` |
| `note` | `TEXT` | nullable | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

Index: `idx_order_history_order ON order_status_history (order_id, created_at ASC)`

### Matching fields (migration 006)

Orders store `shortage_minutes` (0–30), `incentive_points` (0–100) and nullable `prep_checked_at` with an index for ACCEPTED orders. `dispatch:prep:{orderId}` is a 30-second Redis string containing a provisional rider ID. It grants no access or reservation.

### Recovery records (migration 005)

- `orders.offline_since` starts the observed dropout window. `watchdog_checked_at` rotates active assignments through the worker.
- `order_outbox` records order, version, kind, payload, attempts, due time and publication time. Unique on order, version and kind. Pending rows are indexed by deadline and order.
- `delivery_alerts` stores one incident per order, rider, opening time and optional resolution time.
- `rider_location_history.sample_id` is a unique UUID. Existing rows can have null IDs.

### `offers`

Migration 004 adds nullable `allocation_decision JSONB` for the [dispatch strategy and ranking details](DISPATCH_ROADMAP.md). Historical offers can have no decision.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Returned as `offer_id` |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE CASCADE` | |
| `rider_id` | `UUID` | `NOT NULL REFERENCES riders(id)` | |
| `status` | `offer_status` | `NOT NULL DEFAULT 'CREATED'` | |
| `attempt_round` | `INTEGER` | `NOT NULL DEFAULT 1` | |
| `distance_km` | `DOUBLE PRECISION` | `NOT NULL` | Distance rider -> restaurant at offer time |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | `created_at + OFFER_TTL_SECONDS` |
| `responded_at` | `TIMESTAMPTZ` | nullable | Set on accept/decline/expire/cancel |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

**Hard DB Invariants (CRITICAL — Correctness Backstops):**
```sql
-- At most ONE active (pending) offer per order at any instant
CREATE UNIQUE INDEX uq_offers_one_active_per_order
  ON offers (order_id) WHERE status = 'CREATED';

-- At most ONE accepted offer per order ever
CREATE UNIQUE INDEX uq_offers_one_accepted_per_order
  ON offers (order_id) WHERE status = 'ACCEPTED';

-- Never offer the same order to the same rider twice in the same wave
CREATE UNIQUE INDEX uq_offers_order_rider_round
  ON offers (order_id, rider_id, attempt_round);

-- Fast rider offers lookup (GET /api/riders/:id/offers)
CREATE INDEX idx_offers_rider_active
  ON offers (rider_id, created_at DESC) WHERE status = 'CREATED';

-- Fast expiry sweeper
CREATE INDEX idx_offers_created_expires
  ON offers (expires_at ASC) WHERE status = 'CREATED';
```

### `payments`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | |
| `order_id` | `UUID` | `NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` | One payment record per order |
| `provider_event_id` | `TEXT` | nullable `UNIQUE` | Last successful event ID |
| `amount` | `INTEGER` | `NOT NULL CHECK (amount >= 0)` | |
| `status` | `payment_status` | `NOT NULL DEFAULT 'PENDING'` | |
| `paid_at` | `TIMESTAMPTZ` | nullable | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### `payment_events` (Webhook Replay Protection)

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `event_id` | `TEXT` | `PRIMARY KEY` | Webhook `body.id` — duplicate insert rejected by PK |
| `event_type` | `TEXT` | `NOT NULL` | e.g. `payment.succeeded` |
| `order_id` | `UUID` | nullable | Parsed from `data.order_id` |
| `amount` | `INTEGER` | nullable | Parsed from `data.amount` |
| `payload_hash` | `TEXT` | `NOT NULL` | SHA-256 of raw body |
| `processing_result` | `TEXT` | `NOT NULL` | `APPLIED` / `IGNORED_AMOUNT_MISMATCH` / `IGNORED_UNKNOWN_ORDER` / `IGNORED_TYPE` |
| `received_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### `idempotency_keys`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `actor_id` | `UUID` | `NOT NULL REFERENCES users(id) ON DELETE CASCADE` | Scoped per customer |
| `idempotency_key` | `TEXT` | `NOT NULL` | From `Idempotency-Key` header |
| `request_hash` | `TEXT` | `NOT NULL` | SHA-256 of canonicalized request body |
| `order_id` | `UUID` | nullable `REFERENCES orders(id)` | Filled once committed |
| `response_status` | `INTEGER` | nullable | e.g. `201` |
| `response_body` | `JSONB` | nullable | Cached exact response |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW() + INTERVAL '24 hours'` | |

Primary key: `PRIMARY KEY (actor_id, idempotency_key)`.

The sweeper deletes up to 500 expired keys per tick with `FOR UPDATE SKIP LOCKED`. A request can renew an expired key immediately, even before cleanup. Deleting a key preserves its order.

### `rider_location_history` (Sampled, Not Every Ping)

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `BIGSERIAL` | `PRIMARY KEY` | |
| `rider_id` | `UUID` | `NOT NULL REFERENCES riders(id) ON DELETE CASCADE` | |
| `order_id` | `UUID` | nullable `REFERENCES orders(id)` | Populated if rider has active order |
| `lat` | `DOUBLE PRECISION` | `NOT NULL` | |
| `lng` | `DOUBLE PRECISION` | `NOT NULL` | |
| `recorded_at` | `TIMESTAMPTZ` | `NOT NULL` | |

Index: `idx_rider_loc_hist_rider_time ON rider_location_history (rider_id, recorded_at DESC)`.  
Retention: prune rows older than 48h (simple daily/periodic cleanup query in worker).

### `delay_classifications`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE CASCADE` | |
| `reason` | `delay_reason` | `NOT NULL` | Fixed enum |
| `confidence` | `DOUBLE PRECISION` | `NOT NULL CHECK (confidence BETWEEN 0 AND 1)` | `1.0` for deterministic threshold hits |
| `evidence` | `JSONB` | `NOT NULL` | Exact elapsed seconds & threshold used |
| `source` | `TEXT` | `NOT NULL` | `rules` or `llm_refined` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

Index: `idx_delay_class_order ON delay_classifications (order_id, created_at DESC)`.

## 3. Redis Keys & Data Structures

| Key Pattern | Redis Type | Contents | TTL | Expected Cardinality |
|---|---|---|---|---|
| `rider:online_since:{riderId}` | String | Continuous session start in Unix ms | Offline threshold, renewed on ping | Online riders |
| `riders:h3:{city}:{cell}` | GEO | Riders in resolution 7 cell | Move or stale prune | Local fleet |
| `riders:h3:membership` | HASH | Rider ID to current GEO cell key | Move or stale prune | Indexed fleet |
| `riders:h3:{city}:members` | SET | Rider IDs for coverage check | Move or stale prune | Indexed city |
| `riders:geo` | `GEO` (Sorted Set) | Member: `rider_id`, score: geohash of `(lng, lat)` | None (filtered by `riders:last_seen`) | 100 (eval) – 50k (city) |
| `riders:last_seen` | `ZSET` | Member: `rider_id`, score: Unix ms of last ping | None (pruned when > 1h stale) | 100 – 50k |
| `rider:pos:{riderId}` | `HASH` | `lat`, `lng`, `speed_kmh`, `heading`, `ts_ms`, `fix_ms`, `sequence`, `accuracy_m`, `flushed_at_ms` | Greater of 300s and offline threshold | 100 – 50k |
| `rider:active_orders:{riderId}` | `SET` | Assigned order IDs or an idle marker | Active `60s`, idle `15s` | Recently pinging riders |
| `loc:history:stream` | STREAM | Sample UUID and JSON | Delete after SQL commit | Pending samples |
| `track:published:{orderId}` | HASH | Last version and event ID | 7200s | Recently updated orders |
| `track:order:{orderId}` | `Pub/Sub channel` | JSON SSE event envelope (`id`, `event`, `data`) | Ephemeral | 1 per active SSE viewer |
| `track:stream:{orderId}` | `STREAM` | Fields: `event`, `data` (monotonic stream ID for `Last-Event-ID`) | `7200s` (`MAXLEN ~ 100`) | Active orders (hundreds–thousands) |
| `bull:dispatch-order:*` | BullMQ internal | Initial `dispatch-<orderId>`, retry and sweep `dispatch-<orderId>-att-v<version>` | Removed on completion or final failure | Tens–thousands |
| `bull:offer-timeout:*` | BullMQ internal | Delayed 30s timeout jobs (`timeout-<offerId>`) | `removeOnComplete: 1000` | Active offers (~100–2000) |
| `rl:{scope}:{key}` | `STRING` | Fixed/sliding counter for `@fastify/rate-limit` | `60s` | Active clients |

## 4. Correctness Constraint Summary

| Invariant | Primary Enforcement | Hard DB Backstop |
|---|---|---|
| One order -> at most one assigned rider | `FOR UPDATE` on `orders` row | Single column `orders.assigned_rider_id` + `uq_offers_one_accepted_per_order` |
| One order -> at most one active pending offer | `FOR UPDATE` on `orders` row | `uq_offers_one_active_per_order` (`WHERE status='CREATED'`) |
| Rider never exceeds capacity | Atomic `UPDATE riders SET active_load = active_load + 1 ... WHERE active_load < capacity` | `CHECK (active_load >= 0 AND active_load <= capacity)` |
| No duplicate order per `Idempotency-Key` | Insert into `idempotency_keys` first inside tx (`ON CONFLICT`) | `PRIMARY KEY (actor_id, idempotency_key)` |
| No replayed payment webhook | Insert into `payment_events` inside tx (`ON CONFLICT DO NOTHING`) | `PRIMARY KEY (event_id)` |
| No re-offering same rider in same wave | Candidate filter against existing `offers` | `uq_offers_order_rider_round` |
| No accept before payment | Service checks `payment_status === 'SUCCEEDED'` inside tx | Checked under `orders` row lock |

### Dispatch operations

Version 4 of `offers.allocation_decision` adds the deployment city and zero-based pickup queue partition to the previous scoring and matching fields. Earlier rows remain readable. Operations calculations reuse existing tables. Redis stores response counters in `ops:gps:<city>` and recent violation counts in `ops:incidents:<city>`. Neither is a durable audit trail.
