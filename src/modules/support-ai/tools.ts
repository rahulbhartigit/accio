import type { Role } from '../../common/auth.js';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DelayReason, DispatchState, OrderStatus, PaymentStatus } from '../../common/types.js';
import { computeEta } from '../locations/eta.js';
import { getRiderPosition } from '../locations/service.js';
import { classifyOrderDelay, type DelayClassification } from './delay-classifier.js';

export interface SupportToolContext {
  callerId: string;
  callerRole: Role;
}

interface OrderFullRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_state: DispatchState;
  total: number;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_minutes: number | null;
  cancelled_reason: string | null;
  created_at: Date;
  updated_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  prep_eta_minutes: number;
}

async function loadAuthorizedOrder(orderId: string, ctx: SupportToolContext): Promise<OrderFullRow | null> {
  const { rows } = await db.query<OrderFullRow>(
    `SELECT o.*, r.prep_eta_minutes
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  const order = rows[0];
  if (!order) return null;

  if (ctx.callerRole !== 'admin' && !(ctx.callerRole === 'customer' && order.customer_id === ctx.callerId)) {
    throw new AppError(403, 'FORBIDDEN', 'You can only ask support about your own orders');
  }
  return order;
}

export async function toolGetOrderStatus(orderId: string, ctx: SupportToolContext) {
  const order = await loadAuthorizedOrder(orderId, ctx);
  if (!order) return { found: false as const };
  return {
    found: true as const,
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    dispatch_state: order.dispatch_state,
    total: order.total,
    currency: order.currency,
    assigned_rider_id: order.assigned_rider_id,
    cancelled_reason: order.cancelled_reason,
    created_at: order.created_at.toISOString(),
    updated_at: order.updated_at.toISOString(),
    delivered_at: order.delivered_at?.toISOString() ?? null,
    cancelled_at: order.cancelled_at?.toISOString() ?? null,
  };
}

export async function toolGetRiderLocationAndEta(orderId: string, ctx: SupportToolContext) {
  const order = await loadAuthorizedOrder(orderId, ctx);
  if (!order) return { found: false as const };

  const riderPos = order.assigned_rider_id
    ? await getRiderPosition(order.assigned_rider_id).catch(() => null)
    : null;

  const eta = computeEta({
    status: order.status,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    riderLocation: riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : null,
    assignedRiderId: order.assigned_rider_id,
    prepEtaMinutes: order.prep_eta_minutes,
    acceptedAt: order.accepted_at,
    previousEtaMinutes: order.eta_minutes,
  });

  return {
    found: true as const,
    rider_assigned: order.assigned_rider_id !== null,
    rider_online: riderPos ? riderPos.online : null,
    last_seen_seconds_ago: riderPos ? riderPos.lastSeenSecondsAgo : null,
    lat: riderPos ? Math.round(riderPos.lat * 10_000) / 10_000 : null,
    lng: riderPos ? Math.round(riderPos.lng * 10_000) / 10_000 : null,
    eta_minutes: eta.etaMinutes ?? order.eta_minutes,
    phase: eta.phase,
    stale_location: eta.staleLocation,
  };
}

export async function toolGetOrderTimeline(orderId: string, ctx: SupportToolContext) {
  const order = await loadAuthorizedOrder(orderId, ctx);
  if (!order) return { found: false as const };

  const [historyRes, offersRes] = await Promise.all([
    db.query<{ from_status: OrderStatus | null; to_status: OrderStatus; actor_role: string; created_at: Date }>(
      `SELECT from_status, to_status, actor_role, created_at
       FROM order_status_history
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [orderId],
    ),
    db.query<{ status: string; count: string }>(
      `SELECT status, COUNT(*)::text AS count
       FROM offers
       WHERE order_id = $1
       GROUP BY status`,
      [orderId],
    ),
  ]);

  let activeOffers = 0;
  let expiredOffers = 0;
  for (const row of offersRes.rows) {
    if (row.status === 'CREATED') activeOffers = Number(row.count);
    if (row.status === 'EXPIRED') expiredOffers = Number(row.count);
  }

  return {
    found: true as const,
    events: historyRes.rows.map((row) => ({
      from_status: row.from_status,
      to_status: row.to_status,
      actor_role: row.actor_role,
      at: row.created_at.toISOString(),
    })),
    active_offers_count: activeOffers,
    expired_offers_count: expiredOffers,
  };
}

export async function toolGetDelaySignals(
  orderId: string,
  ctx: SupportToolContext,
): Promise<{ found: false } | ({ found: true; classification: DelayClassification; expired_offers_count: number; reason: DelayReason })> {
  const order = await loadAuthorizedOrder(orderId, ctx);
  if (!order) return { found: false };

  const [expiredRes, riderPos] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM offers WHERE order_id = $1 AND status = 'EXPIRED'`,
      [orderId],
    ),
    order.assigned_rider_id ? getRiderPosition(order.assigned_rider_id).catch(() => null) : Promise.resolve(null),
  ]);

  const expiredOffersCount = Number(expiredRes.rows[0]?.count ?? 0);
  const classification = classifyOrderDelay({
    status: order.status,
    paymentStatus: order.payment_status,
    dispatchState: order.dispatch_state,
    assignedRiderId: order.assigned_rider_id,
    prepEtaMinutes: order.prep_eta_minutes,
    expiredOffersCount,
    riderOnline: riderPos ? riderPos.online : null,
    createdAt: order.created_at,
    acceptedAt: order.accepted_at,
    readyAt: order.ready_at,
    assignedAt: order.assigned_at,
    pickedUpAt: order.picked_up_at,
  });

  // Persist classification for ops auditing
  await db.query(
    `INSERT INTO delay_classifications (order_id, reason, confidence, evidence, source)
     VALUES ($1, $2::delay_reason, $3, $4::jsonb, 'rules')`,
    [orderId, classification.primaryReason, classification.confidence, JSON.stringify(classification.evidence)],
  ).catch((error) => console.error('Failed to persist delay classification', { orderId, error }));

  return {
    found: true,
    classification,
    expired_offers_count: expiredOffersCount,
    reason: classification.primaryReason,
  };
}
