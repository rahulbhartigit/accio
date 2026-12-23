import { roadTimes, type RoadTimes } from './routing.js';
import { redis } from '../../common/redis.js';
import { dispatchWeights, rankRiders, type RiderStats } from './scoring.js';
import { config } from '../../common/config.js';
import { db, withTransaction } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DispatchState, OrderStatus } from '../../common/types.js';
import {
  REDIS_KEYS,
  cleanupOfflineRiders,
  findNearestOnlineRiders,
  flushLocationHistory,
  pruneOldLocationHistory,
  setRiderActiveOrder,
} from '../locations/service.js';
import { pruneExpiredIdempotencyKeys } from '../orders/service.js';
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
  ready_at: Date;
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

const riderStatsSql = `SELECT r.id, r.active_load, r.capacity, r.idle_since,
           history.accepted, history.outcomes,
           CASE WHEN r.active_load > 0 THEN (
             SELECT json_agg(json_build_object(
               'lat', CASE WHEN o.status = 'PICKED_UP' THEN o.dropoff_lat ELSE o.pickup_lat END,
               'lng', CASE WHEN o.status = 'PICKED_UP' THEN o.dropoff_lng ELSE o.pickup_lng END,
               'readyMs', CASE WHEN o.status = 'READY' THEN extract(epoch FROM o.ready_at)*1000 END))
             FROM (
               SELECT status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ready_at FROM orders
               WHERE assigned_rider_id = r.id AND status IN ('READY','PICKED_UP')
               UNION ALL
               SELECT o.status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ready_at
               FROM offers f JOIN orders o ON o.id = f.order_id
               WHERE f.rider_id = r.id AND f.status = 'CREATED'
             ) o
           ) END AS stops
         FROM riders r
         CROSS JOIN LATERAL (
           SELECT count(*)::int AS outcomes, (count(*) FILTER (WHERE status = 'ACCEPTED'))::int AS accepted
           FROM (SELECT status FROM offers WHERE rider_id = r.id
                 AND status IN ('ACCEPTED','DECLINED','EXPIRED') ORDER BY created_at DESC LIMIT 50) recent
         ) history
         WHERE r.id = ANY($1::uuid[]) AND r.active_load < r.capacity
           AND NOT EXISTS (SELECT 1 FROM offers WHERE order_id = $2 AND rider_id = r.id AND attempt_round = $3)`;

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
    `SELECT id, status, assigned_rider_id, dispatch_state, ready_at, pickup_lat, pickup_lng, dispatch_attempts, dispatch_round
     FROM orders
     WHERE id = $1 AND (next_dispatch_at IS NULL OR next_dispatch_at <= clock_timestamp())`,
    [orderId],
  );
  const pre = preRes.rows[0];
  if (!pre || pre.status !== 'READY' || pre.assigned_rider_id !== null) {
    return { kind: 'DONE' };
  }

  const weighted = config.DISPATCH_STRATEGY === 'weighted_greedy';
  const radiusKm = pickRadiusKm(pre.dispatch_attempts);
  const searchKm = weighted ? Math.max(radiusKm, pickRadiusKm(pre.dispatch_attempts + 2)) : radiusKm;
  // Capacity and round exclusions live in PostgreSQL, so a fixed GEO count
  // can hide the first eligible rider behind stale or full riders.
  let candidates = await findNearestOnlineRiders(pre.pickup_lat, pre.pickup_lng, searchKm, null);

  let ids = candidates.map(c => c.riderId);
  let roads = new Map<string, RoadTimes>();
  if (weighted && ids.length && config.OSRM_URL) {
    const round = pre.dispatch_round + Number(pre.dispatch_state === 'ESCALATED');
    const preview = await db.query<RiderStats>(riderStatsSql, [ids, orderId, round]);
    roads = await roadTimes({ lat: pre.pickup_lat, lng: pre.pickup_lng }, candidates, preview.rows, radiusKm);
    // Discard estimates for riders who moved during the network call.
    const positions = new Map(candidates.map(r => [r.riderId, r]));
    candidates = await findNearestOnlineRiders(pre.pickup_lat, pre.pickup_lng, searchKm, null);
    for (const r of candidates) {
      const old = positions.get(r.riderId);
      if (old?.lat !== r.lat || old.lng !== r.lng) roads.delete(r.riderId);
    }
    ids = candidates.map(c => c.riderId);
  }
  const sessions = new Map<string, number>();
  if (weighted && ids.length) {
    const starts = await redis.mget(ids.map(REDIS_KEYS.onlineSince));
    starts.forEach((start, i) => { if (start) sessions.set(ids[i]!, Number(start)); });
  }

  // Lock the order first, then claim at most one rider in strategy order.
  const outcome = await withTransaction(async (tx) => {
    const orderRes = await tx.query<OrderDispatchRow>(
      `SELECT id, status, assigned_rider_id, dispatch_state, ready_at, pickup_lat, pickup_lng, dispatch_attempts, dispatch_round
       FROM orders
       WHERE id = $1 AND (next_dispatch_at IS NULL OR next_dispatch_at <= clock_timestamp())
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

    // Only an offer made after the escalation cooldown opens a new round.
    const newRound = order.dispatch_state === 'ESCALATED';
    const round = order.dispatch_round + (newRound ? 1 : 0);
    const eligibility = `
      FROM unnest($1::uuid[]) WITH ORDINALITY AS c(id, position)
      JOIN riders r ON r.id = c.id
      WHERE r.active_load < r.capacity
        AND ($4::integer[] IS NULL OR r.active_load = ($4::integer[])[c.position])
        AND NOT EXISTS (
          SELECT 1 FROM offers f
          WHERE f.order_id = $2 AND f.rider_id = r.id AND f.attempt_round = $3
        )`;
    let ranked: ReturnType<typeof rankRiders> = [];
    if (weighted && ids.length) {
      // One snapshot for all candidates. Score before locking any rider.
      const stats = await tx.query<RiderStats>(
        riderStatsSql,
        [ids, orderId, round],
      );
      ranked = rankRiders({ lat: order.pickup_lat, lng: order.pickup_lng }, candidates, stats.rows, sessions, radiusKm,
        Date.now(), roads, order.ready_at?.getTime());
    }
    const candidateIds = weighted ? ranked.map(r => r.id) : ids;
    const params = [candidateIds, orderId, round, weighted ? ranked.map(r => r.load) : null];
    const claimed = await tx.query<{ id: string; active_load: number; capacity: number }>(
      `SELECT r.id, r.active_load, r.capacity ${eligibility}
       ORDER BY c.position
       LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,
      params,
    );
    const chosen = candidates.find((candidate) => candidate.riderId === claimed.rows[0]?.id);

    if (!chosen) {
      const nextAttempts = order.dispatch_attempts + 1;
      const escalate = nextAttempts >= config.DISPATCH_MAX_ATTEMPTS;
      // A normal read can see eligible rows skipped by the locking query. Only
      // those warrant a fast retry. Count every miss so lock waits are bounded.
      const contended = !escalate && candidateIds.length > 0 &&
        (await tx.query(`SELECT 1 ${eligibility} LIMIT 1`, params)).rowCount === 1;
      const nextState: DispatchState = escalate ? 'ESCALATED' : 'SEARCHING';
      const delayMs = escalate ? 30_000 : contended ? 300
        : Math.min(config.DISPATCH_RETRY_BASE_MS * (2 ** (nextAttempts - 1)), 15_000);
      const retry = await tx.query<{ version: number }>(
        `UPDATE orders
         SET dispatch_attempts = $2,
             dispatch_state = $3::dispatch_state,
             next_dispatch_at = clock_timestamp() + $4::int * INTERVAL '1 millisecond',
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1 RETURNING version`,
        [orderId, nextAttempts, nextState, delayMs],
      );
      return {
        kind: contended ? 'CONTENDED' as const : 'RETRY' as const,
        version: retry.rows[0]!.version, delayMs,
      };
    }

    const selected = ranked.find(r => r.id === chosen.riderId);
    const decision = {
      strategy: config.DISPATCH_STRATEGY, version: 2, radiusKm, searchKm,
      candidateCount: candidateIds.length, distanceKm: chosen.distanceKm,
      reservedLoadBefore: claimed.rows[0]!.active_load, capacity: claimed.rows[0]!.capacity,
      ...(selected && { selected, weights: dispatchWeights() }),
    };
    // Reserve capacity slot atomically at offer creation
    await tx.query(
      `UPDATE riders SET active_load = active_load + 1 WHERE id = $1`,
      [chosen.riderId],
    );

    const offerRes = await tx.query<OfferRow>(
      `INSERT INTO offers (order_id, rider_id, status, attempt_round, distance_km, expires_at, allocation_decision)
       VALUES ($1, $2, 'CREATED', $3, $4, clock_timestamp() + make_interval(secs => $5::double precision), $6::jsonb)
       RETURNING id, order_id, rider_id, status, attempt_round, distance_km, expires_at`,
      [orderId, chosen.riderId, round, chosen.distanceKm, config.OFFER_TTL_SECONDS, decision],
    );
    const offer = offerRes.rows[0]!;

    await tx.query(
      `UPDATE orders
       SET dispatch_state = 'OFFERED',
           dispatch_round = $2,
           dispatch_attempts = $3,
           next_dispatch_at = NULL,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [orderId, round, newRound ? 1 : order.dispatch_attempts + 1],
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

  if (outcome.kind === 'CONTENDED' || outcome.kind === 'RETRY') {
    await enqueueDispatchOrder(orderId, outcome.kind, {
      attemptKey: `v${outcome.version}`,
      delayMs: outcome.delayMs,
    });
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

    // Cancellation keeps the historical assignment, but ends acceptance.
    if (order.status === 'CANCELLED') {
      return { kind: 'ORDER_CANCELLED' as const };
    }
    if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
      return { kind: 'OK' as const, orderId: order.id, idempotent: true, status: order.status, eta: order.eta_minutes };
    }
    // Order already assigned to another rider
    if (order.assigned_rider_id !== null && order.assigned_rider_id !== riderId) {
      return { kind: 'OFFER_NOT_ACTIVE' as const, reason: 'already_assigned' };
    }
    // Already expired / declined / cancelled
    if (offer.status === 'EXPIRED') {
      return { kind: 'OFFER_EXPIRED' as const };
    }
    if (offer.status !== 'CREATED') {
      return { kind: 'OFFER_NOT_ACTIVE' as const, reason: offer.status };
    }

    // NOW() is frozen at BEGIN. Decide at the write, after all lock waits,
    // using the original timestamp precision stored in PostgreSQL.
    const decision = await tx.query<{ status: 'ACCEPTED' | 'EXPIRED' }>(
      `UPDATE offers
       SET status = CASE WHEN expires_at <= clock_timestamp()
                         THEN 'EXPIRED'::offer_status ELSE 'ACCEPTED'::offer_status END,
           responded_at = clock_timestamp()
       WHERE id = $1 RETURNING status`,
      [offerId],
    );
    if (decision.rows[0]!.status === 'EXPIRED') {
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

    // A valid acceptance keeps the reservation made at offer creation.
    await tx.query(
      `UPDATE orders
       SET assigned_rider_id = $2,
           dispatch_state = 'ASSIGNED',
           assigned_at = clock_timestamp(),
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

    const expired = await tx.query(
      `UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
       WHERE id = $1 AND expires_at <= clock_timestamp()`,
      [offerId],
    );
    if (expired.rowCount !== 1) {
      return { expired: false, redispatch: false, orderId: order.id };
    }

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
  const stuckOrders = await db.query<{ id: string; version: number }>(
    `SELECT o.id, o.version
     FROM orders o
     WHERE o.status = 'READY'
       AND o.assigned_rider_id IS NULL
       AND o.dispatch_state IN ('SEARCHING', 'OFFERED', 'ESCALATED')
       AND (o.next_dispatch_at IS NULL OR o.next_dispatch_at <= NOW())
       AND NOT EXISTS (
         SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'CREATED'
       )
     ORDER BY o.ready_at ASC
     LIMIT 200`,
  );
  let requeuedOrders = 0;
  for (const row of stuckOrders.rows) {
    await enqueueDispatchOrder(row.id, 'SWEEP', {
      attemptKey: `v${row.version}`,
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

  await pruneExpiredIdempotencyKeys();

  // 4) Prune old history roughly every 120 ticks (~10 min at 5s interval)
  if (sweepTickCount % 120 === 0) {
    await pruneOldLocationHistory().catch((error) => console.error('Location history prune error', error));
  }

  return { expiredOffers, requeuedOrders, flushedHistory };
}
