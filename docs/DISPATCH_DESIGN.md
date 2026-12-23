# Dispatch Design — Tomato Live (20 pts + Walkthrough Critical)

Target workload: **300 concurrent `READY` orders / 100 riders in 2 minutes**, **zero double assignment**, **zero capacity violations**, fast capacity-aware assignment, clean 30-second offer timeout cascade.

## 1. Trigger & Queue Contract

[Phase 8](DISPATCH_ROADMAP.md#phase-8--reliability-and-recovery) stages order, payment and offer events in PostgreSQL. The relay publishes and schedules initial dispatch, offer timeout and redispatch jobs after commit. The watchdog reassigns dropped riders before pickup and opens admin alerts after pickup.

After an order reaches `READY`, the relay queues a BullMQ job on `dispatch-order` by default. The initial job ID is `dispatch-<orderId>`. Expiry and decline jobs include the offer ID. Delayed retries and sweeper replacements use `dispatch-<orderId>-att-v<version>` so concurrent sweeps can share one queued job. Completed and exhausted dispatch jobs are removed to allow later recovery.

Every five seconds by default the worker expires up to 200 overdue offers and checks up to 200 unassigned `READY` orders in `SEARCHING`, `OFFERED` or `ESCALATED`. An order needs a dispatch job when there is no `CREATED` offer and `next_dispatch_at` is null or due. Workers check the deadline again under the order lock. Duplicate jobs cannot spend multiple retries during the same backoff.

## 2. Candidate Selection & Radius Expansion

[Phase 9 matching](DISPATCH_ROADMAP.md#phase-9--advanced-matching) groups competing jobs per worker. The flow solver proposes rider IDs. Each reservation still goes through the existing transaction and exclusion checks. A failed proposal triggers a fresh search. A shortage or contention status notification cannot enqueue an early READY job.

1. Search within 3, 6, 10 and 15 km by default. Each pair of attempts advances one step, up to the last configured radius.
2. [Phase 7](DISPATCH_ROADMAP.md#phase-7--geospatial-intelligence) searches overlapping H3 cells or the global GEO index. Redis `GEOSEARCH ... ASC WITHDIST WITHCOORD` returns riders throughout that radius. `ZMSCORE` excludes riders with missing or stale heartbeats. A fixed count before these checks could hide an available rider behind stale or full riders.
3. The default [weighted strategy](DISPATCH_ROADMAP.md) checks one additional radius for idle alternatives and ranks by idle preference and cost. When configured, OSRM supplies road times before locking. Recheck freshness, workload and combined-trip budgets during selection. The `nearest_available` baseline uses distance order within the current radius. PostgreSQL uses `WITH ORDINALITY` to preserve the chosen ranking. Skip riders at capacity, riders already offered the order this round and rows locked by another transaction.
4. On a miss, save the deadline and increment the attempt counter in the same transaction. If eligible riders appear locked, retry in 300 ms. Otherwise back off for 2, 4, 8 and then 15 seconds by default.
5. At the configured miss threshold (eight attempts by default), mark the order `ESCALATED` and retry every 30 seconds. After the cooldown a previously offered rider is eligible again. The first successful offer starts the next round with one attempt. Empty searches leave the round unchanged.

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

## 5. Worker and offer handling

### 5.1 Dispatch worker

See [processDispatchJob](../src/modules/dispatch/service.ts) for the transaction and [dispatch-race.test.ts](../tests/integration/dispatch-race.test.ts) for the recovery tests. The worker reads coordinates before querying Redis, then locks the order and checks eligibility again. A successful claim reserves capacity, inserts one active offer and clears the retry deadline in one transaction. The worker queues the timeout after commit. If it crashes between those operations, the sweeper expires the overdue offer.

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

    // Cancellation takes precedence over a historical acceptance.
    if (order.status === 'CANCELLED') {
      return { kind: 'ORDER_CANCELLED' };
    }
    if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
      return { kind: 'OK', offer, order, idempotent: true };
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
| Duplicate accept (same rider, already `ACCEPTED`, order still valid) | `200` | — | Idempotent no-op |
| Late accept (`clock_timestamp() >= expires_at`, delayed job not yet run) | `409` | `OFFER_EXPIRED` | Commits `EXPIRED`, `active_load--`, enqueues next dispatch |
| Late accept (already `EXPIRED` by worker/sweeper) | `409` | `OFFER_EXPIRED` | No-op |
| Order already assigned to another rider | `409` | `OFFER_NOT_ACTIVE` | No-op |
| Wrong rider JWT / offer belongs to another rider | `403` | `FORBIDDEN` | No-op |
| Order cancelled before accept or replay | `409` | `ORDER_CANCELLED` | No-op |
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

## Phase 10 queue routing

The default city and a single partition preserve `dispatch-order`. Other layouts use `dispatch-order-<city>-<zone>`. Producers read the pickup for multi-zone jobs, compute its resolution 8 H3 index, shift out 21 unused bits and take the remainder modulo the partition count. A partition groups cells and need not be geographically contiguous. Each queue has a separate matching window. The partition never filters rider candidates. Neighboring H3 cells and the Redis GEO fallback remain searchable, even across queue boundaries. Order locks, offer uniqueness, version checks and atomic rider reservations still arbitrate contention between workers. See the [rollout procedure](DISPATCH_ROADMAP.md#implementation-and-rollout).
