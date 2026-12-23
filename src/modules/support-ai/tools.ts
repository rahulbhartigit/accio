import type { Role } from '../../common/auth.js';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DispatchState, OrderStatus, PaymentStatus } from '../../common/types.js';
import { computeEta } from '../locations/eta.js';
import { getActiveRiderPosition } from '../locations/service.js';
import { classifyOrderDelay } from './delay-classifier.js';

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
  shortage_minutes: number;
  eta_minutes: number | null;
  created_at: Date;
  updated_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  prep_eta_minutes: number;
  expired_offers: number;
  active_offers: number;
}

async function loadAuthorizedOrder(orderId: string, ctx: SupportToolContext): Promise<OrderFullRow | null> {
  const { rows } = await db.query<OrderFullRow>(
    `SELECT o.*, r.prep_eta_minutes,
            (SELECT count(*)::int FROM offers WHERE order_id = o.id
               AND (status = 'EXPIRED' OR (status = 'CREATED' AND expires_at <= NOW()))) AS expired_offers,
            (SELECT count(*)::int FROM offers WHERE order_id = o.id
               AND status = 'CREATED' AND expires_at > NOW()) AS active_offers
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

function toolGetOrderStatus(order: OrderFullRow) {
  return {
    found: true as const,
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    dispatch_state: order.dispatch_state,
    total: order.total,
    currency: order.currency,
    assigned_rider_id: order.assigned_rider_id,
    created_at: order.created_at.toISOString(),
    updated_at: order.updated_at.toISOString(),
    delivered_at: order.delivered_at?.toISOString() ?? null,
    cancelled_at: order.cancelled_at?.toISOString() ?? null,
  };
}

export async function toolGetRiderLocationAndEta(orderId: string, ctx: SupportToolContext) {
  const order = await loadAuthorizedOrder(orderId, ctx);
  if (!order) return { found: false as const };

  return riderLocationAndEta(order);
}

async function riderLocationAndEta(order: OrderFullRow) {
  const riderPos = await getActiveRiderPosition(order).catch(() => null);

  const eta = computeEta({
    status: order.status,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    riderLocation: riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : null,
    assignedRiderId: order.assigned_rider_id,
    prepEtaMinutes: order.prep_eta_minutes,
    acceptedAt: order.accepted_at,
    shortageMinutes: order.shortage_minutes, previousEtaMinutes: order.eta_minutes,
  });

  return {
    found: true as const,
    rider_assigned: order.assigned_rider_id !== null,
    rider_online: riderPos ? riderPos.online : null,
    last_seen_seconds_ago: riderPos ? riderPos.lastSeenSecondsAgo : null,
    lat: riderPos ? Math.round(riderPos.lat * 10_000) / 10_000 : null,
    lng: riderPos ? Math.round(riderPos.lng * 10_000) / 10_000 : null,
    eta_minutes: eta.etaMinutes,
    phase: eta.phase,
    stale_location: eta.staleLocation,
  };
}

function toolGetOrderTimeline(order: OrderFullRow) {
  return {
    ready_at: order.ready_at?.toISOString() ?? null,
    picked_up_at: order.picked_up_at?.toISOString() ?? null,
    delivered_at: order.delivered_at?.toISOString() ?? null,
    active_offers_count: order.active_offers,
    expired_offers_count: order.expired_offers,
  };
}

function toolGetDelaySignals(order: OrderFullRow, riderOnline: boolean | null) {
  return classifyOrderDelay({
    status: order.status,
    paymentStatus: order.payment_status,
    dispatchState: order.dispatch_state,
    assignedRiderId: order.assigned_rider_id,
    prepEtaMinutes: order.prep_eta_minutes,
    expiredOffersCount: order.expired_offers,
    riderOnline,
    createdAt: order.created_at,
    acceptedAt: order.accepted_at,
    readyAt: order.ready_at,
    assignedAt: order.assigned_at,
    pickedUpAt: order.picked_up_at,
  });
}

// All four tools share one authorized order snapshot and one rider lookup.
// A transition between independent reads must never mix status and delay facts.
export async function getSupportFacts(orderId: string, ctx: SupportToolContext) {
  const order = await loadAuthorizedOrder(orderId, ctx);
  if (!order) return null;
  const status = toolGetOrderStatus(order);
  const timeline = toolGetOrderTimeline(order);
  const eta = await riderLocationAndEta(order);
  const classification = toolGetDelaySignals(order, eta.rider_online);

  // Persist classification for ops auditing
  await db.query(
    `INSERT INTO delay_classifications (order_id, reason, confidence, evidence, source)
     VALUES ($1, $2::delay_reason, $3, $4::jsonb, 'rules')`,
    [orderId, classification.primaryReason, classification.confidence, JSON.stringify(classification.evidence)],
  ).catch((error) => console.error('Failed to persist delay classification', { orderId, error }));

  return { status, timeline, eta, delayReason: classification.primaryReason };
}
