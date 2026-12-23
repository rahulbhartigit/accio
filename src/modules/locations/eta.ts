import { config } from '../../common/config.js';
import type { LatLng, OrderStatus } from '../../common/types.js';

const EARTH_RADIUS_KM = 6_371;
const ROAD_DETOUR_FACTOR = 1.3;
const PICKUP_BUFFER_MIN = 1.0;
const DISPATCH_BUFFER_MIN = 3.0;
const MIN_ETA_MIN = 1.0;
const MAX_ETA_MIN = 120.0;
const EMA_NEW_WEIGHT = 0.65;
const EMA_PREV_WEIGHT = 0.35;
const MOVING_AWAY_TOLERANCE_KM = 0.15;

export type EtaPhase =
  | 'PREP'
  | 'AWAITING_RIDER'
  | 'TO_RESTAURANT'
  | 'TO_CUSTOMER'
  | 'DELIVERED'
  | 'CANCELLED';

export interface EtaInput {
  shortageMinutes?: number;
  status: OrderStatus;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation?: LatLng | null | undefined;
  assignedRiderId?: string | null | undefined;
  prepEtaMinutes?: number | undefined;
  acceptedAt?: Date | string | null | undefined;
  previousEtaMinutes?: number | null | undefined;
  previousPhase?: EtaPhase | null | undefined;
  previousDistanceKm?: number | null | undefined;
  avgSpeedKmh?: number | undefined;
  nowMs?: number | undefined;
}

export interface EtaResult {
  etaMinutes: number | null;
  phase: EtaPhase;
  distanceKm: number | null;
  staleLocation: boolean;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_KM * c;
}

export function travelMinutes(from: LatLng, to: LatLng, avgSpeedKmh = config.RIDER_AVG_SPEED_KMH): number {
  const speed = Number.isFinite(avgSpeedKmh) && avgSpeedKmh > 0 ? avgSpeedKmh : 25;
  const distanceKm = haversineKm(from, to) * ROAD_DETOUR_FACTOR;
  return (distanceKm / speed) * 60;
}

function clampRoundEta(value: number): number {
  if (!Number.isFinite(value)) return MIN_ETA_MIN;
  const clamped = Math.min(MAX_ETA_MIN, Math.max(MIN_ETA_MIN, value));
  return Math.round(clamped * 10) / 10;
}

export function resolveEtaPhase(status: OrderStatus, assignedRiderId?: string | null): EtaPhase {
  switch (status) {
    case 'PLACED':
    case 'ACCEPTED':
      return 'PREP';
    case 'READY':
      return assignedRiderId ? 'TO_RESTAURANT' : 'AWAITING_RIDER';
    case 'PICKED_UP':
      return 'TO_CUSTOMER';
    case 'DELIVERED':
      return 'DELIVERED';
    case 'CANCELLED':
      return 'CANCELLED';
  }
}

export function computeEta(input: EtaInput): EtaResult {
  const phase = resolveEtaPhase(input.status, input.assignedRiderId);
  const speed = input.avgSpeedKmh ?? config.RIDER_AVG_SPEED_KMH;
  const nowMs = input.nowMs ?? Date.now();

  if (phase === 'DELIVERED') {
    return { etaMinutes: 0, phase, distanceKm: 0, staleLocation: false };
  }
  if (phase === 'CANCELLED') {
    return { etaMinutes: null, phase, distanceKm: null, staleLocation: false };
  }

  const restaurantToCustomerMin = travelMinutes(input.pickup, input.dropoff, speed);

  if (phase === 'PREP') {
    const prepTotal = input.prepEtaMinutes ?? config.RESTAURANT_PREP_ETA_MIN;
    let prepRemaining = prepTotal;
    if (input.status === 'ACCEPTED' && input.acceptedAt) {
      const acceptedMs = typeof input.acceptedAt === 'string' ? Date.parse(input.acceptedAt) : input.acceptedAt.getTime();
      if (Number.isFinite(acceptedMs)) {
        const elapsedMin = Math.max(0, (nowMs - acceptedMs) / 60_000);
        prepRemaining = Math.max(1, prepTotal - elapsedMin);
      }
    }
    return {
      etaMinutes: clampRoundEta(prepRemaining + restaurantToCustomerMin),
      phase,
      distanceKm: Math.round(haversineKm(input.pickup, input.dropoff) * 1000) / 1000,
      staleLocation: false,
    };
  }

  if (phase === 'AWAITING_RIDER') {
    return {
      etaMinutes: clampRoundEta(DISPATCH_BUFFER_MIN + (input.shortageMinutes ?? 0) + restaurantToCustomerMin),
      phase,
      distanceKm: Math.round(haversineKm(input.pickup, input.dropoff) * 1000) / 1000,
      staleLocation: false,
    };
  }

  // TO_RESTAURANT or TO_CUSTOMER
  if (!input.riderLocation) {
    const fallback = typeof input.previousEtaMinutes === 'number' && Number.isFinite(input.previousEtaMinutes)
      ? clampRoundEta(input.previousEtaMinutes)
      : clampRoundEta(phase === 'TO_RESTAURANT' ? PICKUP_BUFFER_MIN + restaurantToCustomerMin : restaurantToCustomerMin);
    return {
      etaMinutes: fallback,
      phase,
      distanceKm: null,
      staleLocation: true,
    };
  }

  let rawEta: number;
  let distToTargetKm: number;
  if (phase === 'TO_RESTAURANT') {
    const toRestKm = haversineKm(input.riderLocation, input.pickup);
    distToTargetKm = toRestKm;
    rawEta = travelMinutes(input.riderLocation, input.pickup, speed) + PICKUP_BUFFER_MIN + restaurantToCustomerMin;
  } else {
    const toCustKm = haversineKm(input.riderLocation, input.dropoff);
    distToTargetKm = toCustKm;
    rawEta = travelMinutes(input.riderLocation, input.dropoff, speed);
  }

  let finalEta = rawEta;
  const samePhase = input.previousPhase === phase;
  const prev = input.previousEtaMinutes;
  if (samePhase && typeof prev === 'number' && Number.isFinite(prev) && prev > 0) {
    let smoothed = EMA_NEW_WEIGHT * rawEta + EMA_PREV_WEIGHT * prev;
    if (
      typeof input.previousDistanceKm === 'number'
      && Number.isFinite(input.previousDistanceKm)
      && distToTargetKm <= input.previousDistanceKm + MOVING_AWAY_TOLERANCE_KM
    ) {
      if (distToTargetKm <= input.previousDistanceKm) {
        smoothed = Math.min(smoothed, prev);
      }
    }
    finalEta = smoothed;
  }

  return {
    etaMinutes: clampRoundEta(finalEta),
    phase,
    distanceKm: Math.round(distToTargetKm * 1000) / 1000,
    staleLocation: false,
  };
}
