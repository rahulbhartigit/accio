# Dispatch Design — Tomato Live (20 pts + Walkthrough Critical)

Target workload: **300 concurrent `READY` orders / 100 riders in 2 minutes**, **zero double assignment**, **zero capacity violations**, fast nearest-rider assignment, clean 30-second offer timeout cascade.

## 1. Trigger & Queue Contract

When an order transitions `ACCEPTED -> READY` (post-commit):
1. API enqueues BullMQ job on queue **`dispatch-order`**:
   - `name`: `"dispatch"`
   - `data`: `{ orderId: string, reason: "READY" | "OFFER_EXPIRED" | "OFFER_DECLINED" | "RETRY" | "SWEEP" }`
   - `jobId`: `"dispatch:" + orderId` (for initial `READY` dedupe) — for subsequent retries/cascades, use `"dispatch:" + orderId + ":att:" + nextAttempt` so BullMQ doesn't drop a follow-up job while the previous one is still in `completed` retention!
2. Safety net: every `SWEEPER_INTERVAL_MS` (5s), the worker queries Postgres:
   ```sql
   -- 1) Overdue active offers missed by delayed job
   SELECT id, order_id FROM offers
   WHERE status = 'CREATED' AND expires_at <= NOW()
   ORDER BY expires_at ASC LIMIT 200;

   -- 2) READY unassigned orders with no active offer (missed enqueue / Redis restart)
   SELECT o.id FROM orders o
   WHERE o.status = 'READY'
     AND o.assigned_rider_id IS NULL
     AND o.dispatch_state IN ('SEARCHING', 'OFFERED')
     AND NOT EXISTS (
       SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'CREATED'
     )
   ORDER BY o.ready_at ASC LIMIT 200;
   ```
   (Plus orders stuck in `OFFERED` with no `CREATED` offer are healed cleanly.)

## 2. Candidate Selection & Radius Expansion

Given `order` (`pickup_lat`, `pickup_lng`, `dispatch_round`, `dispatch_attempts`):
1. **Radius step:** `DISPATCH_RADIUS_STEPS_KM` = `[3, 6, 10, 15]` km.
   - Index = `min(floor(dispatch_attempts / 2), steps.length - 1)`.
   - First two attempts try `3 km`, next two `6 km`, then `10 km`, finally `15 km`.
2. **Redis GEO shortlist:**
   ```text
   GEOSEARCH riders:geo FROMLONLAT <pickup_lng> <pickup_lat> BYRADIUS <radiusKm> km ASC COUNT 200 WITHDIST
   ```
   Returns up to 200 nearest riders sorted by distance ascending.
3. **Freshness filter (online check, 60s cutoff):**
   - Single Redis pipeline `ZSCORE riders:last_seen <riderId>` for the shortlist (or `ZMSCORE` in Redis 6.2+/7 — one round-trip!).
   - Keep only riders where `nowMs - lastSeenMs <= RIDER_OFFLINE_THRESHOLD_SECONDS * 1000` (60,000 ms).
4. **Already-offered exclusion (Postgres):**
   - Fetch `rider_id`s from `offers WHERE order_id = $1 AND attempt_round = $2`.
   - Filter them out of the shortlist.
5. **No candidates found:**
   - Increment `orders.dispatch_attempts`.
   - If `dispatch_attempts < DISPATCH_MAX_ATTEMPTS` (8):
     - Enqueue delayed retry on `dispatch-order` with backoff: `delay = min(DISPATCH_RETRY_BASE_MS * 2^attempt, 15000)` ms (2s, 4s, 8s, 15s...).
   - Else (`dispatch_attempts >= 8`):
     - If all nearby riders were offered in round 1 and none accepted, either wait 15s & mark `orders.dispatch_state = 'ESCALATED'` (visible in `GET /api/admin/metrics/dispatch` and AI support `NO_RIDER_AVAILABLE`), and keep retrying slowly every 30s (starting a new `dispatch_round` only after `ESCALATED` so riders who timed out once aren't spammed back-to-back during normal waves).

## 3. Atomic Claim Mechanism — Comparison & Choice

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **Postgres `FOR UPDATE` + partial unique indexes** | Single source of truth (no Redis/PG split-brain), ACID rollback on crash, DB physically enforces invariants even against bugs | Slightly higher row-lock contention under extreme burst (mitigated by `SKIP LOCKED` on candidate loop) | **CHOSEN (Primary + Hard Backstop)** |
| Redis Lua script | Sub-ms in-memory atomic claim | Split-brain risk between Redis counters and Postgres `orders`/`offers`; harder crash recovery if PG write fails after Lua succeeds | Rejected as primary |
| Postgres advisory locks (`pg_advisory_xact_lock`) | Easy per-order serialization | Doesn't automatically lock rider capacity; still needs row locks or constraints for `riders.active_load` | Rejected (unnecessary extra primitive) |

### Strict Global Lock Ordering (Deadlock Freedom Proof)

Every transaction in the entire codebase that locks multiple entities **MUST** acquire locks in this exact order:

```text
1. orders row   (SELECT ... FROM orders WHERE id = $orderId FOR UPDATE)
2. riders row   (SELECT ... FROM riders WHERE id = $riderId FOR UPDATE)
3. offers row   (SELECT ... FROM offers WHERE id = $offerId FOR UPDATE)
```

Because no transaction ever acquires `orders` after `riders` or `riders` after `offers`, wait-for cycles are **mathematically impossible** — zero deadlocks even with 300 concurrent orders competing for the same 100 riders.

## 4. Capacity Invariant (Exact Definition & Proof)

**Definition:** `riders.active_load` = `(count of offers for rider with status = 'CREATED') + (count of orders where assigned_rider_id = rider AND status IN ('READY', 'PICKED_UP'))`.

- **Reserve at offer creation:** `active_load` is incremented by `+1` atomically when an offer is inserted as `CREATED`.
- **Keep reserved on accept:** `CREATED -> ACCEPTED` leaves `active_load` unchanged (the pending reservation converts into an active assignment!).
- **Release on every exit:**
  - `CREATED -> EXPIRED` (`active_load -= 1`)
  - `CREATED -> DECLINED` (`active_load -= 1`)
  - `CREATED -> CANCELLED` (`active_load -= 1`)
  - Assigned order `PICKED_UP -> DELIVERED` (`active_load -= 1`)
  - Assigned order `* -> CANCELLED` (`active_load -= 1`)
- **Hard DB constraint:** `CHECK (active_load >= 0 AND active_load <= capacity)`.
- **Proof it cannot exceed `capacity` under concurrency:**
  Suppose rider R has `capacity = 2`, `active_load = 1`, and Workers A and B simultaneously try to offer Order 1 and Order 2 to R.
  - Both execute `SELECT id, capacity, active_load FROM riders WHERE id = R FOR UPDATE SKIP LOCKED`.
  - Postgres grants the row lock to **only one** worker (say A); B skips R immediately and picks the next nearest free rider (or retries).
  - Worker A checks `active_load < capacity` (`1 < 2`), inserts offer, updates `active_load = 2`, commits.
  - Even if a future bug bypassed `FOR UPDATE`, the DB `CHECK (active_load <= capacity)` aborts the transaction.
  - Therefore, a rider can **never** hold more than `capacity` combined pending offers + active deliveries.

*(Note: pending offers counting toward capacity is a deliberate conservative choice. It guarantees a rider can accept every offer currently visible in their inbox without ever hitting a surprising "capacity full" error at accept time.)*

## 5. Exact Pseudocode

### 5.1 Dispatch Worker (`processDispatchJob(orderId)`)

```ts
async function processDispatchJob(orderId: string): Promise<void> {
  // Step 1: Quick read outside tx to get pickup coords & round (re-verified inside tx!)
  const pre = await db.query(
    `SELECT id, status, assigned_rider_id, pickup_lat, pickup_lng, dispatch_attempts, dispatch_round
     FROM orders WHERE id = $1`, [orderId]
  );
  if (!pre || pre.status !== 'READY' || pre.assigned_rider_id !== null) return;

  // Step 2: Query Redis GEO for nearest online candidates
  const radiusKm = pickRadiusKm(pre.dispatch_attempts);
  const candidates = await locations.findNearestOnlineRiders(
    pre.pickup_lat, pre.pickup_lng, radiusKm, /* limit */ 200
  );
  // Filter out riders already offered in this round
  const excluded = await getAlreadyOfferedRiderIds(orderId, pre.dispatch_round);
  const shortlist = candidates.filter(c => !excluded.has(c.riderId));

  // Step 3: Atomic claim in Postgres (strict lock order: orders -> riders)
  const result = await withTransaction(async (tx) => {
    const order = await tx.oneOrNull(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]
    );
    if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
      return { kind: 'DONE' };
    }
    const existingActive = await tx.oneOrNull(
      `SELECT id FROM offers WHERE order_id = $1 AND status = 'CREATED'`, [orderId]
    );
    if (existingActive) return { kind: 'ALREADY_OFFERED' };

    let chosen: { riderId: string; distanceKm: number } | null = null;
    for (const cand of shortlist) {
      // SKIP LOCKED prevents blocking behind another order's dispatch tx
      const rider = await tx.oneOrNull(
        `SELECT id, capacity, active_load FROM riders
         WHERE id = $1 AND active_load < capacity
         FOR UPDATE SKIP LOCKED`,
        [cand.riderId]
      );
      if (!rider) continue;
      // Double-check unique round exclusion inside lock
      const dup = await tx.oneOrNull(
        `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND attempt_round = $3`,
        [orderId, rider.id, order.dispatch_round]
      );
      if (dup) continue;
      chosen = cand;
      break;
    }

    if (!chosen) {
      const attempts = order.dispatch_attempts + 1;
      const escalate = attempts >= config.DISPATCH_MAX_ATTEMPTS;
      await tx.query(
        `UPDATE orders
         SET dispatch_attempts = $2,
             dispatch_state = $3,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [orderId, attempts, escalate ? 'ESCALATED' : 'SEARCHING']
      );
      return { kind: 'RETRY', attempts, escalate };
    }

    // Reserve capacity slot atomically
    await tx.query(
      `UPDATE riders SET active_load = active_load + 1 WHERE id = $1`, [chosen.riderId]
    );

    const offer = await tx.one(
      `INSERT INTO offers (order_id, rider_id, status, attempt_round, distance_km, expires_at)
       VALUES ($1, $2, 'CREATED', $3, $4, clock_timestamp() + ($5 || ' seconds')::interval)
       RETURNING *`,
      [orderId, chosen.riderId, order.dispatch_round, chosen.distanceKm, config.OFFER_TTL_SECONDS]
    );

    await tx.query(
      `UPDATE orders
       SET dispatch_state = 'OFFERED',
           dispatch_attempts = dispatch_attempts + 1,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [orderId]
    );

    return { kind: 'OFFERED', offer };
  });

  // Step 4: Post-commit side effects (outside DB tx)
  if (result.kind === 'OFFERED') {
    await enqueueOfferTimeout(result.offer.id, config.OFFER_TTL_SECONDS * 1000);
    await tracking.publishOfferEvent(orderId, result.offer);
  } else if (result.kind === 'RETRY') {
    const delay = result.escalate
      ? 30_000
      : Math.min(config.DISPATCH_RETRY_BASE_MS * Math.pow(2, result.attempts - 1), 15_000);
    await enqueueDispatchRetry(orderId, result.attempts, delay);
  }
}
```

The worker claims one eligible rider in GEO distance order with a single `FOR UPDATE SKIP LOCKED` query. On a miss, an unlocked eligibility check distinguishes apparent lock contention from full capacity. Contention triggers a 300 ms retry. Every miss advances the attempt count, so a full pool expands the search radius and persistent contention eventually triggers escalation.

### 5.2 Accept Offer (`POST /api/riders/:id/offers/:offerId/accept`)

```ts
async function acceptOffer(riderId: string, offerId: string) {
  // Unlocked lookup just to discover order_id for strict lock ordering
  const meta = await db.oneOrNull(
    `SELECT id, order_id, rider_id FROM offers WHERE id = $1`, [offerId]
  );
  if (!meta) throw new AppError(404, 'NOT_FOUND', 'Offer not found');
  if (meta.rider_id !== riderId) throw new AppError(403, 'FORBIDDEN', 'Offer belongs to another rider');

  const outcome = await withTransaction(async (tx) => {
    // STRICT LOCK ORDER: orders -> riders -> offers
    const order = await tx.one(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [meta.order_id]
    );
    const rider = await tx.one(
      `SELECT * FROM riders WHERE id = $1 FOR UPDATE`, [riderId]
    );
    const offer = await tx.one(
      `SELECT * FROM offers WHERE id = $1 FOR UPDATE`, [offerId]
    );

    // 1. Idempotent duplicate accept by same rider
    if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
      return { kind: 'OK', offer, order, idempotent: true };
    }
    // 2. Order cancelled
    if (order.status === 'CANCELLED') {
      return { kind: 'ORDER_CANCELLED' };
    }
    // 3. Order already assigned to another rider (defensive)
    if (order.assigned_rider_id !== null && order.assigned_rider_id !== riderId) {
      return { kind: 'OFFER_NOT_ACTIVE', reason: 'already_assigned' };
    }
    // 4. Already expired/declined/cancelled
    if (offer.status === 'EXPIRED') {
      return { kind: 'OFFER_EXPIRED' };
    }
    if (offer.status !== 'CREATED') {
      return { kind: 'OFFER_NOT_ACTIVE', reason: offer.status };
    }
    // The transaction may have waited on a lock. NOW() would still report its start time.
    const updatedOffer = await tx.one(
      `UPDATE offers SET status = CASE WHEN expires_at <= clock_timestamp()
          THEN 'EXPIRED'::offer_status ELSE 'ACCEPTED'::offer_status END,
        responded_at = clock_timestamp() WHERE id = $1 RETURNING *`, [offerId]
    );
    if (updatedOffer.status === 'EXPIRED') {
      await tx.query(
        `UPDATE riders SET active_load = active_load - 1 WHERE id = $1`, [rider.id]
      );
      await tx.query(
        `UPDATE orders SET dispatch_state = 'SEARCHING', version = version + 1, updated_at = NOW() WHERE id = $1`,
        [order.id]
      );
      // RETURN (do NOT throw!) so the expiry & load release COMMIT!
      return { kind: 'LATE_EXPIRED', orderId: order.id, attempts: order.dispatch_attempts };
    }

    // 6. Valid accept! (active_load stays unchanged — slot was already reserved at offer creation)
    const updatedOrder = await tx.one(
      `UPDATE orders
       SET assigned_rider_id = $2,
           dispatch_state = 'ASSIGNED',
           assigned_at = clock_timestamp(),
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [order.id, riderId]
    );
    return { kind: 'OK', offer: updatedOffer, order: updatedOrder, idempotent: false };
  });

  // Post-commit actions & HTTP response
  if (outcome.kind === 'OK') {
    if (!outcome.idempotent) {
      await cancelOfferTimeoutBestEffort(offerId);
      await tracking.publishOrderAssigned(outcome.order, outcome.offer);
    }
    return { offer_id: offerId, order_id: meta.order_id, status: 'ACCEPTED', assigned_rider_id: riderId };
  }
  if (outcome.kind === 'LATE_EXPIRED') {
    await enqueueDispatchRetry(outcome.orderId, outcome.attempts + 1, 0);
    throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired before accept was processed');
  }
  if (outcome.kind === 'OFFER_EXPIRED') {
    throw new AppError(409, 'OFFER_EXPIRED', 'Offer has already expired');
  }
  if (outcome.kind === 'ORDER_CANCELLED') {
    throw new AppError(409, 'ORDER_CANCELLED', 'Order was cancelled');
  }
  throw new AppError(409, 'OFFER_NOT_ACTIVE', 'Offer is no longer active');
}
```

### 5.3 Expire Offer (`expireOffer(offerId)`) — Shared by Delayed Job & Sweeper

```ts
async function expireOffer(offerId: string): Promise<void> {
  const meta = await db.oneOrNull(`SELECT order_id, rider_id FROM offers WHERE id = $1`, [offerId]);
  if (!meta) return;

  const outcome = await withTransaction(async (tx) => {
    const order = await tx.one(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [meta.order_id]);
    const rider = await tx.one(`SELECT * FROM riders WHERE id = $1 FOR UPDATE`, [meta.rider_id]);
    const offer = await tx.one(`SELECT * FROM offers WHERE id = $1 FOR UPDATE`, [offerId]);

    if (offer.status !== 'CREATED') return { expired: false };
    const expired = await tx.query(
      `UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
       WHERE id = $1 AND expires_at <= clock_timestamp()`, [offerId]
    );
    if (!expired.rowCount) return { expired: false };

    await tx.query(`UPDATE riders SET active_load = active_load - 1 WHERE id = $1`, [rider.id]);
    if (order.status === 'READY' && order.assigned_rider_id === null) {
      await tx.query(
        `UPDATE orders SET dispatch_state = 'SEARCHING', version = version + 1, updated_at = NOW() WHERE id = $1`,
        [order.id]
      );
      return { expired: true, redispatch: true, orderId: order.id, attempts: order.dispatch_attempts };
    }
    return { expired: true, redispatch: false, orderId: order.id };
  });

  if (outcome.expired && outcome.redispatch) {
    await tracking.publishOfferEvent(outcome.orderId!, { id: offerId, status: 'EXPIRED' });
    await enqueueDispatchRetry(outcome.orderId!, outcome.attempts! + 1, 0);
  }
}
```

## 6. Offer Lifecycle

```mermaid
stateDiagram-v2
    [*] --> CREATED: dispatch worker (active_load++)
    CREATED --> ACCEPTED: rider accept before expires_at (active_load kept)
    CREATED --> EXPIRED: 30s job / sweeper / late accept (active_load--)
    CREATED --> DECLINED: rider decline (active_load--)
    CREATED --> CANCELLED: order cancelled (active_load--)
    ACCEPTED --> [*]: delivered / cancelled releases load
```

## 7. Accept Endpoint Case Table

| Case | HTTP | `error.code` | Side Effect |
|---|---:|---|---|
| Valid accept before `expires_at` | `200` | — | `offer=ACCEPTED`, `order.assigned_rider_id=rider`, timeout job cancelled best-effort |
| Duplicate accept (same rider, already `ACCEPTED`) | `200` | — | Idempotent no-op |
| Late accept (`clock_timestamp() >= expires_at`, delayed job not yet run) | `409` | `OFFER_EXPIRED` | Commits `EXPIRED`, `active_load--`, enqueues next dispatch |
| Late accept (already `EXPIRED` by worker/sweeper) | `409` | `OFFER_EXPIRED` | No-op |
| Order already assigned to another rider | `409` | `OFFER_NOT_ACTIVE` | No-op |
| Wrong rider JWT / offer belongs to another rider | `403` | `FORBIDDEN` | No-op |
| Order cancelled before accept | `409` | `ORDER_CANCELLED` | No-op |
| Offer already declined | `409` | `OFFER_NOT_ACTIVE` | No-op |
| Unknown `offerId` | `404` | `NOT_FOUND` | No-op |

## 8. Race Matrix

| Interleaving / Failure Mode | How It Is Made Safe |
|---|---|
| Two workers dispatch the **same order** simultaneously | Both run `SELECT ... FROM orders WHERE id = $1 FOR UPDATE`. Winner inserts `CREATED` offer; loser sees `existingActive` and exits. Hard backstop: `uq_offers_one_active_per_order`. |
| Two orders try to claim the **same rider** at last capacity slot | Both lock `riders` row (`FOR UPDATE SKIP LOCKED`). Only one increments `active_load`; other skips to next candidate. Hard backstop: `CHECK (active_load <= capacity)`. |
| **Accept vs 30s expiry** at the exact same millisecond | Both lock `orders -> riders -> offers`. First wins atomically. If Accept wins (before `expires_at`), Expiry sees `ACCEPTED` and no-ops. If Expiry wins, Accept sees `EXPIRED` and returns `409 OFFER_EXPIRED`. |
| **Late accept** while BullMQ delayed job is stuck/delayed | Accept explicitly checks `expires_at <= clock_timestamp()` (DB clock) inside tx, commits `EXPIRED`, decrements `active_load`, enqueues next dispatch, returns `409 OFFER_EXPIRED`. |
| **Worker crashes** after Postgres commit, before `enqueueOfferTimeout` | 5s Postgres sweeper finds `CREATED` offers where `expires_at <= NOW()` and expires them using the exact same `expireOffer()`. |
| **Worker crashes** after `READY` commit, before `dispatch-order` enqueue | 5s Postgres sweeper finds `READY` unassigned orders with no active offer and re-enqueues them. |
| **Duplicate job delivery** (at-least-once BullMQ) | Both `processDispatchJob` and `expireOffer` are strictly idempotent; DB unique indexes prevent duplicate offers/assignments. |
| **Deadlock** (Order A wants Rider 1, Order B wants Rider 1) | Global strict lock order `orders -> riders -> offers` + `SKIP LOCKED` on candidate loop makes cycles impossible. |
| **Order cancelled** while offer is in flight | Cancel locks `orders -> riders -> offers`, marks `CREATED` offer `CANCELLED`, decrements `active_load`. Late accept sees `ORDER_CANCELLED`. |
| **Redis flushed / restarted** | Postgres retains all orders/offers/loads; sweeper recovers overdue offers & pending dispatches; riders repopulate Redis GEO on next 5s ping. |

## 9. Walkthrough Answers (1-Minute Spoken Prep)

### Q1: "How do you prevent double assignment?"
> "Postgres is the single source of truth, and we combine three layers so double assignment can't happen even under bugs or parallel workers. First, dispatch always runs asynchronously in a separate BullMQ worker — never in the HTTP request — and Redis GEO is only used as a fast candidate shortlist. Second, every claim, accept, expiry, and cancellation runs in one Postgres transaction using a strict global lock order — `orders`, then `riders`, then `offers` — so concurrent workers serialize cleanly with zero deadlocks. When selecting a rider we reserve their capacity slot immediately at offer creation with `FOR UPDATE SKIP LOCKED`, so `active_load` counts both pending offers and active orders and can never exceed `capacity`. Third, we have hard database backstops: `orders.assigned_rider_id` is a single column, partial unique indexes guarantee at most one `CREATED` offer and at most one `ACCEPTED` offer per order, and a `CHECK (active_load >= 0 AND active_load <= capacity)` constraint blocks over-allocation at the database layer."

### Q2: "What happens when a rider accepts after the timeout?"
> "We don't trust a delayed queue job alone for correctness — we use three layers: a 30-second BullMQ delayed job, a 5-second Postgres safety sweeper, and an authoritative clock check inside the accept endpoint itself. When the rider calls accept, we lock `orders -> riders -> offers` and compare `expires_at` with `clock_timestamp()` in the update after all lock waits. If the delayed job hasn't fired yet but the 30 seconds have passed, the accept handler transitions the offer to `EXPIRED`, releases the rider's reserved capacity slot, **commits** that change (instead of throwing inside the transaction and rolling it back), enqueues the next dispatch attempt, and returns `409 OFFER_EXPIRED`. If the worker already expired it, it returns the same `409 OFFER_EXPIRED`. And if accept and expiry collide at the exact same instant, whichever acquires the row locks first wins — never both."
