import type { Role } from '../../common/auth.js';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DelayReason } from '../../common/types.js';
import { countOnlineRiders } from '../locations/service.js';
import { generateSupportAnswer, type GroundedSupportSnapshot, type SupportMode } from './llm-provider.js';
import {
  toolGetDelaySignals,
  toolGetOrderStatus,
  toolGetOrderTimeline,
  toolGetRiderLocationAndEta,
} from './tools.js';

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface SupportAskResponse {
  order_id: string | null;
  answer: string;
  grounded_data: Record<string, unknown>;
  tools_used: string[];
  delay_reason: DelayReason;
  mode: SupportMode;
}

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

  if (!resolvedOrderId) {
    const snapshot: GroundedSupportSnapshot = { found: false, orderId: null };
    const { answer, mode } = await generateSupportAnswer(question, snapshot);
    return {
      order_id: null,
      answer,
      grounded_data: { found: false },
      tools_used: [],
      delay_reason: 'NONE',
      mode,
    };
  }

  const toolsUsed = ['get_order_status'];
  const statusRes = await toolGetOrderStatus(resolvedOrderId, ctx);
  if (!statusRes.found) {
    const snapshot: GroundedSupportSnapshot = { found: false, orderId: resolvedOrderId };
    const { answer, mode } = await generateSupportAnswer(question, snapshot);
    return {
      order_id: resolvedOrderId,
      answer,
      grounded_data: { found: false },
      tools_used: toolsUsed,
      delay_reason: 'NONE',
      mode,
    };
  }

  toolsUsed.push('get_rider_location_and_eta', 'get_order_timeline', 'get_delay_signals');
  const [etaRes, timelineRes, delayRes] = await Promise.all([
    toolGetRiderLocationAndEta(resolvedOrderId, ctx),
    toolGetOrderTimeline(resolvedOrderId, ctx),
    toolGetDelaySignals(resolvedOrderId, ctx),
  ]);

  const delayReason: DelayReason = delayRes.found ? delayRes.reason : 'NONE';
  const expiredOffersCount = timelineRes.found ? timelineRes.expired_offers_count : 0;

  const snapshot: GroundedSupportSnapshot = {
    found: true,
    orderId: resolvedOrderId,
    status: statusRes.status,
    paymentStatus: statusRes.payment_status,
    dispatchState: statusRes.dispatch_state,
    assignedRiderId: statusRes.assigned_rider_id,
    riderOnline: etaRes.found ? etaRes.rider_online : null,
    etaMinutes: etaRes.found ? etaRes.eta_minutes : null,
    expiredOffersCount,
    delayReason,
    deliveredAt: statusRes.delivered_at,
    cancelledReason: statusRes.cancelled_reason,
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
      eta_minutes: etaRes.found ? etaRes.eta_minutes : null,
      rider_online: etaRes.found ? etaRes.rider_online : null,
      expired_offers_count: expiredOffersCount,
      delay_reason: delayReason,
    },
    tools_used: toolsUsed,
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
