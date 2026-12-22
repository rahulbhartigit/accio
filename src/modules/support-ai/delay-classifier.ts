import type { DelayReason, DispatchState, OrderStatus, PaymentStatus } from '../../common/types.js';

export interface DelayClassifierInput {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  dispatchState: DispatchState;
  assignedRiderId: string | null;
  prepEtaMinutes: number;
  expiredOffersCount: number;
  riderOnline: boolean | null;
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  nowMs?: number;
}

export interface DelayClassification {
  primaryReason: DelayReason;
  secondaryReasons: DelayReason[];
  confidence: number;
  evidence: Record<string, unknown>;
}

const PAYMENT_DELAY_SECONDS = 180;
const NO_RIDER_DELAY_SECONDS = 120;
const PREP_BUFFER_SECONDS = 300;
const RIDER_PICKUP_SLOW_SECONDS = 900;
const RIDER_TRANSIT_SLOW_SECONDS = 1_800;
const OTHER_DELAY_SECONDS = 2_700;

function secondsSince(date: Date | null, nowMs: number): number | null {
  if (!date) return null;
  return Math.max(0, Math.round((nowMs - date.getTime()) / 1_000));
}

function secondsBetween(start: Date | null, end: Date | null): number | null {
  if (!start || !end) return null;
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 1_000));
}

export function classifyOrderDelay(input: DelayClassifierInput): DelayClassification {
  const nowMs = input.nowMs ?? Date.now();
  const elapsedByStage = {
    since_created_sec: secondsSince(input.createdAt, nowMs),
    since_accepted_sec: secondsSince(input.acceptedAt, nowMs),
    since_ready_sec: secondsSince(input.readyAt, nowMs),
    since_assigned_sec: secondsSince(input.assignedAt, nowMs),
    since_picked_up_sec: secondsSince(input.pickedUpAt, nowMs),
    prep_duration_sec: secondsBetween(input.acceptedAt, input.readyAt),
  };

  const matches: Array<{ reason: DelayReason; confidence: number; rule: string; details: Record<string, unknown> }> = [];

  // 1. PAYMENT_DELAY
  if (
    input.status === 'PLACED'
    && input.paymentStatus === 'PENDING'
    && (elapsedByStage.since_created_sec ?? 0) > PAYMENT_DELAY_SECONDS
  ) {
    matches.push({
      reason: 'PAYMENT_DELAY',
      confidence: 1.0,
      rule: 'PLACED & PENDING payment > 180s',
      details: { elapsed_seconds: elapsedByStage.since_created_sec, threshold_seconds: PAYMENT_DELAY_SECONDS },
    });
  }

  // 2. NO_RIDER_AVAILABLE
  if (
    input.status === 'READY'
    && input.assignedRiderId === null
    && (
      input.dispatchState === 'ESCALATED'
      || input.expiredOffersCount >= 2
      || (elapsedByStage.since_ready_sec ?? 0) > NO_RIDER_DELAY_SECONDS
    )
  ) {
    matches.push({
      reason: 'NO_RIDER_AVAILABLE',
      confidence: 1.0,
      rule: 'READY unassigned with escalated/expired>=2/wait>120s',
      details: {
        dispatch_state: input.dispatchState,
        expired_offers_count: input.expiredOffersCount,
        elapsed_ready_seconds: elapsedByStage.since_ready_sec,
        threshold_seconds: NO_RIDER_DELAY_SECONDS,
      },
    });
  }

  // 3. RESTAURANT_PREP_DELAY
  const prepThresholdSec = input.prepEtaMinutes * 60 + PREP_BUFFER_SECONDS;
  if (
    (input.status === 'ACCEPTED' && (elapsedByStage.since_accepted_sec ?? 0) > prepThresholdSec)
    || (elapsedByStage.prep_duration_sec !== null && elapsedByStage.prep_duration_sec > prepThresholdSec)
  ) {
    matches.push({
      reason: 'RESTAURANT_PREP_DELAY',
      confidence: 0.9,
      rule: 'prep time > prep_eta + 300s',
      details: {
        since_accepted_sec: elapsedByStage.since_accepted_sec,
        prep_duration_sec: elapsedByStage.prep_duration_sec,
        threshold_seconds: prepThresholdSec,
      },
    });
  }

  // 4. RIDER_SLOW
  if (
    input.assignedRiderId !== null
    && (input.status === 'READY' || input.status === 'PICKED_UP')
    && (
      input.riderOnline === false
      || (input.status === 'PICKED_UP' && (elapsedByStage.since_picked_up_sec ?? 0) > RIDER_TRANSIT_SLOW_SECONDS)
      || (input.status === 'READY' && (elapsedByStage.since_assigned_sec ?? 0) > RIDER_PICKUP_SLOW_SECONDS)
    )
  ) {
    matches.push({
      reason: 'RIDER_SLOW',
      confidence: 0.85,
      rule: 'assigned rider offline or exceeded pickup/transit threshold',
      details: {
        rider_online: input.riderOnline,
        since_assigned_sec: elapsedByStage.since_assigned_sec,
        since_picked_up_sec: elapsedByStage.since_picked_up_sec,
        pickup_threshold_sec: RIDER_PICKUP_SLOW_SECONDS,
        transit_threshold_sec: RIDER_TRANSIT_SLOW_SECONDS,
      },
    });
  }

  // 5. OTHER
  if (
    matches.length === 0
    && input.status !== 'DELIVERED'
    && input.status !== 'CANCELLED'
    && (elapsedByStage.since_created_sec ?? 0) > OTHER_DELAY_SECONDS
  ) {
    matches.push({
      reason: 'OTHER',
      confidence: 0.6,
      rule: 'active order > 2700s with no specific trigger',
      details: { elapsed_seconds: elapsedByStage.since_created_sec, threshold_seconds: OTHER_DELAY_SECONDS },
    });
  }

  const primary = matches[0];
  if (!primary) {
    return {
      primaryReason: 'NONE',
      secondaryReasons: [],
      confidence: 1.0,
      evidence: { elapsed_seconds_by_stage: elapsedByStage, expired_offers_count: input.expiredOffersCount },
    };
  }

  return {
    primaryReason: primary.reason,
    secondaryReasons: matches.slice(1).map((m) => m.reason),
    confidence: primary.confidence,
    evidence: {
      elapsed_seconds_by_stage: elapsedByStage,
      expired_offers_count: input.expiredOffersCount,
      triggered_rule: primary.rule,
      ...primary.details,
    },
  };
}
