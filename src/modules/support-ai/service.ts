import type { Role } from '../../common/auth.js';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DelayReason } from '../../common/types.js';
import { countOnlineRiders } from '../locations/service.js';
import { generateSupportAnswer, type GroundedSupportSnapshot } from './llm-provider.js';
import type { SupportAskResponse } from './schemas.js';
import { getSupportFacts } from './tools.js';

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export async function askSupport(
  callerId: string,
  callerRole: Role,
  question: string,
  explicitOrderId?: string,
): Promise<SupportAskResponse> {
  const ctx = { callerId, callerRole };

  let resolvedOrderId: string | null = explicitOrderId ?? null;
  if (!resolvedOrderId) {
    const match = UUID_REGEX.exec(question);
    if (match) {
      resolvedOrderId = match[0];
    } else if (callerRole === 'customer') {
      const latestRes = await db.query<{ id: string }>(
        'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1',
        [callerId],
      );
      resolvedOrderId = latestRes.rows[0]?.id ?? null;
    }
  }

  const facts = resolvedOrderId ? await getSupportFacts(resolvedOrderId, ctx) : null;
  if (!facts) {
    const snapshot: GroundedSupportSnapshot = { found: false, orderId: resolvedOrderId };
    const { answer, mode } = await generateSupportAnswer(question, snapshot);
    return {
      order_id: resolvedOrderId,
      answer,
      grounded_data: { found: false },
      tools_used: resolvedOrderId ? ['get_order_status'] : [],
      delay_reason: 'NONE',
      mode,
    };
  }

  const { status: statusRes, eta: etaRes, timeline, delayReason } = facts;
  const expiredOffersCount = timeline.expired_offers_count;
  const snapshot: GroundedSupportSnapshot = {
    found: true,
    orderId: resolvedOrderId,
    status: statusRes.status,
    paymentStatus: statusRes.payment_status,
    dispatchState: statusRes.dispatch_state,
    assignedRiderId: statusRes.assigned_rider_id,
    riderOnline: etaRes.rider_online,
    etaMinutes: etaRes.eta_minutes,
    expiredOffersCount,
    delayReason,
    deliveredAt: timeline.delivered_at,
  };

  const { answer, mode } = await generateSupportAnswer(question, snapshot);
  return {
    order_id: resolvedOrderId,
    answer,
    grounded_data: {
      found: true,
      status: statusRes.status,
      payment_status: statusRes.payment_status,
      dispatch_state: statusRes.dispatch_state,
      eta_minutes: etaRes.eta_minutes,
      rider_online: etaRes.rider_online,
      expired_offers_count: expiredOffersCount,
      delay_reason: delayReason,
    },
    tools_used: ['get_order_status', 'get_rider_location_and_eta', 'get_order_timeline', 'get_delay_signals'],
    delay_reason: delayReason,
    mode,
  };
}

export async function getOrderDelays(orderId: string) {
  const orderRes = await db.query('SELECT id FROM orders WHERE id = $1', [orderId]);
  if (orderRes.rowCount === 0) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }
  const { rows } = await db.query<{
    reason: DelayReason;
    confidence: number;
    evidence: Record<string, unknown>;
    source: string;
    created_at: Date;
  }>(
    `SELECT reason, confidence, evidence, source, created_at
     FROM delay_classifications
     WHERE order_id = $1
     ORDER BY created_at DESC`,
    [orderId],
  );
  return {
    order_id: orderId,
    classifications: rows.map((row) => ({
      reason: row.reason,
      confidence: row.confidence,
      evidence: row.evidence,
      source: row.source,
      created_at: row.created_at.toISOString(),
    })),
  };
}

export async function getDispatchMetrics() {
  const [statusRes, activeOffersRes, escalatedRes, overCapRes, onlineRiders] = await Promise.all([
    db.query<{ status: string; count: string }>('SELECT status, COUNT(*)::text AS count FROM orders GROUP BY status'),
    db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM offers WHERE status = 'CREATED' AND expires_at > NOW()`),
    db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM orders WHERE dispatch_state = 'ESCALATED' AND status = 'READY'`),
    db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM riders WHERE active_load > capacity OR active_load < 0'),
    countOnlineRiders().catch(() => 0),
  ]);

  const ordersByStatus: Record<string, number> = {};
  for (const row of statusRes.rows) {
    ordersByStatus[row.status] = Number(row.count);
  }

  return {
    orders_by_status: ordersByStatus,
    active_offers: Number(activeOffersRes.rows[0]?.count ?? 0),
    online_riders: onlineRiders,
    escalated_orders: Number(escalatedRes.rows[0]?.count ?? 0),
    over_capacity_riders: Number(overCapRes.rows[0]?.count ?? 0),
  };
}
