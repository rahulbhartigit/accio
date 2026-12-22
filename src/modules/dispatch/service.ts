import { config } from '../../common/config.js';
import { db, withTransaction } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DispatchState, OrderStatus } from '../../common/types.js';
import {
  cleanupOfflineRiders,
  findNearestOnlineRiders,
  flushLocationHistory,
  pruneOldLocationHistory,
  setRiderActiveOrder,
} from '../locations/service.js';
import { publishTrackingEvent } from '../tracking/publisher.js';
import {
  cancelOfferTimeoutBestEffort,
  enqueueDispatchOrder,
  enqueueOfferTimeout,
} from './queues.js';

interface OrderDispatchRow {
  id: string;
  status: OrderStatus;
  assigned_rider_id: string | null;
  dispatch_state: DispatchState;
  pickup_lat: number;
  pickup_lng: number;
  dispatch_attempts: number;
  dispatch_round: number;
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  attempt_round: number;
  distance_km: number;
  expires_at: Date;
}

function pickRadiusKm(attempts: number): number {
  const steps = config.DISPATCH_RADIUS_STEPS_KM;
  const idx = Math.min(Math.floor(attempts / 2), steps.length - 1);
  return steps[idx] ?? config.DISPATCH_INITIAL_RADIUS_KM;
}

export async function processDispatchJob(orderId: string): Promise<{
  kind: 'DONE' | 'ALREADY_OFFERED' | 'OFFERED' | 'CONTENDED' | 'RETRY';
  offerId?: string;
  riderId?: string;
}> {
  // Unlocked pre-read just to query Redis GEO (re-verified inside transaction under row lock!)
  const preRes = await db.query<OrderDispatchRow>(
    `SELECT id, status, assigned_rider_id, dispatch_state, pickup_lat, pickup_lng, dispatch_attempts, dispatch_round
     FROM orders
     WHERE id = $1`,
    [orderId],
  );
  const pre = preRes.rows[0];
  if (!pre || pre.status !== 'READY' || pre.assigned_rider_id !== null) {
    return { kind: 'DONE' };
  }

  const radiusKm = pickRadiusKm(pre.dispatch_attempts);
  const candidates = await findNearestOnlineRiders(pre.pickup_lat, pre.pickup_lng, radiusKm, 200);

  const offeredRes = await db.query<{ rider_id: string }>(
    `SELECT rider_id FROM offers WHERE order_id = $1 AND attempt_round = $2`,
    [orderId, pre.dispatch_round],
  );
  const excludedIds = new Set(offeredRes.rows.map((row) => row.rider_id));
  const shortlist = candidates.filter((cand) => !excludedIds.has(cand.riderId));

  // STRICT LOCK ORDER: orders -> riders (SKIP LOCKED on candidate loop)
  const outcome = await withTransaction(async (tx) => {
    const orderRes = await tx.query<OrderDispatchRow>(
      `SELECT id, status, assigned_rider_id, dispatch_state, pickup_lat, pickup_lng, dispatch_attempts, dispatch_round
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
      return { kind: 'DONE' as const };
    }

    const activeOfferRes = await tx.query<{ id: string }>(
      `SELECT id FROM offers WHERE order_id = $1 AND status = 'CREATED'`,
      [orderId],
    );
    if ((activeOfferRes.rowCount ?? 0) > 0) {
      return { kind: 'ALREADY_OFFERED' as const };
    }

    let chosen: { riderId: string; distanceKm: number } | null = null;
    let skippedCount = 0;

    for (const cand of shortlist) {
      // SKIP LOCKED avoids waiting on another order's dispatch tx
      const riderRes = await tx.query<{ id: string; capacity: number; active_load: number }>(
        `SELECT id, capacity, active_load
         FROM riders
         WHERE id = $1 AND active_load < capacity
         FOR UPDATE SKIP LOCKED`,
        [cand.riderId],
      );
      const rider = riderRes.rows[0];
      if (!rider) {
        skippedCount += 1;
        continue;
      }

      const dupRes = await tx.query(
        `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND attempt_round = $3`,
        [orderId, rider.id, order.dispatch_round],
      );
      if ((dupRes.rowCount ?? 0) > 0) {
        continue;
      }

      chosen = { riderId: rider.id, distanceKm: cand.distanceKm };
      break;
    }

    if (!chosen) {
      // If all candidates were skipped only due to lock contention / momentarily full slots, retry fast without escalating
      if (shortlist.length > 0 && skippedCount === shortlist.length && order.dispatch_attempts < config.DISPATCH_MAX_ATTEMPTS) {
        await tx.query(
          `UPDATE orders SET dispatch_state = 'SEARCHING', version = version + 1, updated_at = NOW() WHERE id = $1`,
          [orderId],
        );
        return { kind: 'CONTENDED' as const, attempts: order.dispatch_attempts };
      }

      const nextAttempts = order.dispatch_attempts + 1;
      const escalate = nextAttempts >= config.DISPATCH_MAX_ATTEMPTS;
      const nextState: DispatchState = escalate ? 'ESCALATED' : 'SEARCHING';
      await tx.query(
        `UPDATE orders
         SET dispatch_attempts = $2,
             dispatch_state = $3::dispatch_state,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [orderId, nextAttempts, nextState],
      );
      return { kind: 'RETRY' as const, attempts: nextAttempts, escalate };
    }

    // Reserve capacity slot atomically at offer creation
    await tx.query(
      `UPDATE riders SET active_load = active_load + 1 WHERE id = $1`,
      [chosen.riderId],
    );

    const offerRes = await tx.query<OfferRow>(
      `INSERT INTO offers (order_id, rider_id, status, attempt_round, distance_km, expires_at)
       VALUES ($1, $2, 'CREATED', $3, $4, NOW() + make_interval(secs => $5::double precision))
       RETURNING id, order_id, rider_id, status, attempt_round, distance_km, expires_at`,
      [orderId, chosen.riderId, order.dispatch_round, chosen.distanceKm, config.OFFER_TTL_SECONDS],
    );
    const offer = offerRes.rows[0]!;

    await tx.query(
      `UPDATE orders
       SET dispatch_state = 'OFFERED',
           dispatch_attempts = dispatch_attempts + 1,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [orderId],
    );

    return { kind: 'OFFERED' as const, offer };
  });

  // Post-commit side effects
  if (outcome.kind === 'OFFERED') {
    await enqueueOfferTimeout(outcome.offer.id, orderId, config.OFFER_TTL_SECONDS * 1_000);
    await publishTrackingEvent(orderId, 'offer', {
      order_id: orderId,
      offer_id: outcome.offer.id,
      rider_id: outcome.offer.rider_id,
      status: 'CREATED',
      expires_at: outcome.offer.expires_at.toISOString(),
      ts: new Date().toISOString(),
    });
    return { kind: 'OFFERED', offerId: outcome.offer.id, riderId: outcome.offer.rider_id };
  }

  if (outcome.kind === 'CONTENDED') {
    await enqueueDispatchOrder(orderId, 'CONTENDED', {
      attemptKey: `cont-${outcome.attempts}-${Date.now()}`,
      delayMs: 300,
    });
    return { kind: 'CONTENDED' };
  }

  if (outcome.kind === 'RETRY') {
    const delayMs = outcome.escalate
      ? 30_000
      : Math.min(config.DISPATCH_RETRY_BASE_MS * (2 ** Math.max(0, outcome.attempts - 1)), 15_000);
    await enqueueDispatchOrder(orderId, 'RETRY', {
      attemptKey: outcome.attempts,
      delayMs,
    });
    return { kind: 'RETRY' };
  }

  return { kind: outcome.kind };
}

export async function getRiderActiveOffers(riderId: string): Promise<{
  offers: Array<{ offer_id: string; order_id: string }>;
}> {
  const { rows } = await db.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id
     FROM offers
     WHERE rider_id = $1 AND status = 'CREATED' AND expires_at > NOW()
     ORDER BY created_at DESC`,
    [riderId],
  );
  return { offers: rows };
}

export async function acceptOffer(riderId: string, offerId: string): Promise<{
  offer_id: string;
  order_id: string;
  status: 'ACCEPTED';
  assigned_rider_id: string;
}> {
  // Unlocked lookup solely to discover order_id for strict lock ordering
  const metaRes = await db.query<{ id: string; order_id: string; rider_id: string }>(
    'SELECT id, order_id, rider_id FROM offers WHERE id = $1',
    [offerId],
  );
  const meta = metaRes.rows[0];
  if (!meta) {
    throw new AppError(404, 'NOT_FOUND', 'Offer not found');
  }
  if (meta.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Offer belongs to another rider');
  }

  const outcome = await withTransaction(async (tx) => {
    // STRICT GLOBAL LOCK ORDER: orders -> riders -> offers
    const orderRes = await tx.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
      dispatch_state: DispatchState;
      dispatch_attempts: number;
      eta_minutes: number | null;
    }>(
      `SELECT id, status, assigned_rider_id, dispatch_state, dispatch_attempts, eta_minutes
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [meta.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    await tx.query('SELECT id, active_load, capacity FROM riders WHERE id = $1 FOR UPDATE', [riderId]);

    const offerRes = await tx.query<OfferRow>(
      `SELECT id, order_id, rider_id, status, attempt_round, distance_km, expires_at
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId],
    );
    const offer = offerRes.rows[0]!;

    // 1. Idempotent repeat accept by the same rider
    if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
      return { kind: 'OK' as const, orderId: order.id, idempotent: true, status: order.status, eta: order.eta_minutes };
    }
    // 2. Order cancelled
    if (order.status === 'CANCELLED') {
      return { kind: 'ORDER_CANCELLED' as const };
    }
    // 3. Order already assigned to another rider
    if (order.assigned_rider_id !== null && order.assigned_rider_id !== riderId) {
      return { kind: 'OFFER_NOT_ACTIVE' as const, reason: 'already_assigned' };
    }
    // 4. Already expired / declined / cancelled
    if (offer.status === 'EXPIRED') {
      return { kind: 'OFFER_EXPIRED' as const };
    }
    if (offer.status !== 'CREATED') {
      return { kind: 'OFFER_NOT_ACTIVE' as const, reason: offer.status };
    }

    // 5. AUTHORITATIVE LATE-ACCEPT CHECK using Postgres clock (NOW())
    const expiryCheck = await tx.query<{ expired: boolean }>(
      'SELECT ($1::timestamptz <= NOW()) AS expired',
      [offer.expires_at],
    );
    if (expiryCheck.rows[0]?.expired) {
      await tx.query(
        `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId],
      );
      await tx.query(
        `UPDATE riders SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
        [riderId],
      );
      await tx.query(
        `UPDATE orders
         SET dispatch_state = 'SEARCHING', version = version + 1, updated_at = NOW()
         WHERE id = $1`,
        [order.id],
      );
      // Return (do NOT throw inside tx!) so expiry + load release COMMIT!
      return { kind: 'LATE_EXPIRED' as const, orderId: order.id, attempts: order.dispatch_attempts };
    }

    // 6. Valid accept — active_load stays unchanged (slot already reserved at offer creation)
    await tx.query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId],
    );
    await tx.query(
      `UPDATE orders
       SET assigned_rider_id = $2,
           dispatch_state = 'ASSIGNED',
           assigned_at = NOW(),
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [order.id, riderId],
    );

    return { kind: 'OK' as const, orderId: order.id, idempotent: false, status: order.status, eta: order.eta_minutes };
  });

  if (outcome.kind === 'OK') {
    if (!outcome.idempotent) {
      await cancelOfferTimeoutBestEffort(offerId);
      await setRiderActiveOrder(riderId, outcome.orderId).catch(() => undefined);
      const ts = new Date().toISOString();
      await publishTrackingEvent(outcome.orderId, 'offer', {
        order_id: outcome.orderId,
        offer_id: offerId,
        rider_id: riderId,
        status: 'ACCEPTED',
        ts,
      });
      await publishTrackingEvent(outcome.orderId, 'status', {
        order_id: outcome.orderId,
        from_status: outcome.status,
        status: outcome.status,
        dispatch_state: 'ASSIGNED',
        rider_id: riderId,
        eta_minutes: outcome.eta,
        ts,
      });
    }
    return {
      offer_id: offerId,
      order_id: meta.order_id,
      status: 'ACCEPTED',
      assigned_rider_id: riderId,
    };
  }

  if (outcome.kind === 'LATE_EXPIRED') {
    await publishTrackingEvent(outcome.orderId, 'offer', {
      order_id: outcome.orderId,
      offer_id: offerId,
      rider_id: riderId,
      status: 'EXPIRED',
      ts: new Date().toISOString(),
    });
    await enqueueDispatchOrder(outcome.orderId, 'OFFER_EXPIRED', {
      attemptKey: `exp-${offerId}`,
      delayMs: 0,
    });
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

export async function declineOffer(riderId: string, offerId: string): Promise<{
  offer_id: string;
  order_id: string;
  status: 'DECLINED';
}> {
  const metaRes = await db.query<{ id: string; order_id: string; rider_id: string }>(
    'SELECT id, order_id, rider_id FROM offers WHERE id = $1',
    [offerId],
  );
  const meta = metaRes.rows[0];
  if (!meta) throw new AppError(404, 'NOT_FOUND', 'Offer not found');
  if (meta.rider_id !== riderId) throw new AppError(403, 'FORBIDDEN', 'Offer belongs to another rider');

  const outcome = await withTransaction(async (tx) => {
    const orderRes = await tx.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
      dispatch_attempts: number;
    }>(
      'SELECT id, status, assigned_rider_id, dispatch_attempts FROM orders WHERE id = $1 FOR UPDATE',
      [meta.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');

    await tx.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [riderId]);

    const offerRes = await tx.query<{ id: string; status: string }>(
      'SELECT id, status FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    );
    const offer = offerRes.rows[0]!;

    if (offer.status === 'DECLINED') {
      return { redispatch: false, orderId: order.id };
    }
    if (offer.status !== 'CREATED') {
      throw new AppError(409, 'OFFER_NOT_ACTIVE', `Cannot decline offer in status ${offer.status}`);
    }

    await tx.query(
      `UPDATE offers SET status = 'DECLINED', responded_at = NOW() WHERE id = $1`,
      [offerId],
    );
    await tx.query(
      `UPDATE riders SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
      [riderId],
    );

    let redispatch = false;
    if (order.status === 'READY' && order.assigned_rider_id === null) {
      await tx.query(
        `UPDATE orders SET dispatch_state = 'SEARCHING', version = version + 1, updated_at = NOW() WHERE id = $1`,
        [order.id],
      );
      redispatch = true;
    }

    return { redispatch, orderId: order.id };
  });

  await cancelOfferTimeoutBestEffort(offerId);
  if (outcome.redispatch) {
    await publishTrackingEvent(outcome.orderId, 'offer', {
      order_id: outcome.orderId,
      offer_id: offerId,
      rider_id: riderId,
      status: 'DECLINED',
      ts: new Date().toISOString(),
    });
    await enqueueDispatchOrder(outcome.orderId, 'OFFER_DECLINED', {
      attemptKey: `dec-${offerId}`,
      delayMs: 0,
    });
  }

  return { offer_id: offerId, order_id: meta.order_id, status: 'DECLINED' };
}

export async function expireOffer(offerId: string): Promise<{ expired: boolean; redispatched: boolean }> {
  const metaRes = await db.query<{ order_id: string; rider_id: string }>(
    'SELECT order_id, rider_id FROM offers WHERE id = $1',
    [offerId],
  );
  const meta = metaRes.rows[0];
  if (!meta) return { expired: false, redispatched: false };

  const outcome = await withTransaction(async (tx) => {
    // STRICT GLOBAL LOCK ORDER: orders -> riders -> offers
    const orderRes = await tx.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
      dispatch_attempts: number;
    }>(
      'SELECT id, status, assigned_rider_id, dispatch_attempts FROM orders WHERE id = $1 FOR UPDATE',
      [meta.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) return { expired: false, redispatch: false, orderId: meta.order_id };

    await tx.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [meta.rider_id]);

    const offerRes = await tx.query<{ id: string; status: string; expires_at: Date }>(
      'SELECT id, status, expires_at FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    );
    const offer = offerRes.rows[0];
    if (!offer || offer.status !== 'CREATED') {
      return { expired: false, redispatch: false, orderId: order.id };
    }

    const check = await tx.query<{ expired: boolean }>(
      'SELECT ($1::timestamptz <= NOW()) AS expired',
      [offer.expires_at],
    );
    if (!check.rows[0]?.expired) {
      return { expired: false, redispatch: false, orderId: order.id };
    }

    await tx.query(
      `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
      [offerId],
    );
    await tx.query(
      `UPDATE riders SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
      [meta.rider_id],
    );

    let redispatch = false;
    if (order.status === 'READY' && order.assigned_rider_id === null) {
      await tx.query(
        `UPDATE orders SET dispatch_state = 'SEARCHING', version = version + 1, updated_at = NOW() WHERE id = $1`,
        [order.id],
      );
      redispatch = true;
    }

    return { expired: true, redispatch, orderId: order.id };
  });

  if (outcome.expired && outcome.redispatch) {
    await publishTrackingEvent(outcome.orderId, 'offer', {
      order_id: outcome.orderId,
      offer_id: offerId,
      rider_id: meta.rider_id,
      status: 'EXPIRED',
      ts: new Date().toISOString(),
    });
    await enqueueDispatchOrder(outcome.orderId, 'OFFER_EXPIRED', {
      attemptKey: `exp-${offerId}`,
      delayMs: 0,
    });
  }

  return { expired: outcome.expired, redispatched: outcome.redispatch };
}

let sweepTickCount = 0;

export async function runSweeperTick(): Promise<{
  expiredOffers: number;
  requeuedOrders: number;
  flushedHistory: number;
}> {
  sweepTickCount += 1;

  // 1) Overdue active offers missed by delayed job
  const overdueOffers = await db.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'CREATED' AND expires_at <= NOW() ORDER BY expires_at ASC LIMIT 200`,
  );
  let expiredOffers = 0;
  for (const row of overdueOffers.rows) {
    const res = await expireOffer(row.id);
    if (res.expired) expiredOffers += 1;
  }

  // 2) READY unassigned orders with no active offer
  const stuckOrders = await db.query<{ id: string; dispatch_state: DispatchState; dispatch_attempts: number }>(
    `SELECT o.id, o.dispatch_state, o.dispatch_attempts
     FROM orders o
     WHERE o.status = 'READY'
       AND o.assigned_rider_id IS NULL
       AND o.dispatch_state IN ('SEARCHING', 'OFFERED')
       AND NOT EXISTS (
         SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'CREATED'
       )
     ORDER BY o.ready_at ASC
     LIMIT 200`,
  );
  let requeuedOrders = 0;
  for (const row of stuckOrders.rows) {
    if (row.dispatch_state === 'OFFERED') {
      await db.query(
        `UPDATE orders SET dispatch_state = 'SEARCHING', updated_at = NOW() WHERE id = $1 AND dispatch_state = 'OFFERED'`,
        [row.id],
      );
    }
    await enqueueDispatchOrder(row.id, 'SWEEP', {
      attemptKey: `swp-${row.dispatch_attempts}-${Math.floor(Date.now() / 5_000)}`,
      delayMs: 0,
    });
    requeuedOrders += 1;
  }

  // 3) Offline cleanup + sampled location history flush
  await cleanupOfflineRiders().catch((error) => console.error('Offline rider cleanup error', error));
  const flushedHistory = await flushLocationHistory().catch((error) => {
    console.error('Location history flush error', error);
    return 0;
  });

  // 4) Prune old history roughly every 120 ticks (~10 min at 5s interval)
  if (sweepTickCount % 120 === 0) {
    await pruneOldLocationHistory().catch((error) => console.error('Location history prune error', error));
  }

  return { expiredOffers, requeuedOrders, flushedHistory };
}
