export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'REFUNDED',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const DISPATCH_STATES = [
  'IDLE',
  'SEARCHING',
  'OFFERED',
  'ASSIGNED',
  'ESCALATED',
] as const;
export type DispatchState = (typeof DISPATCH_STATES)[number];

export const OFFER_STATUSES = [
  'CREATED',
  'ACCEPTED',
  'EXPIRED',
  'DECLINED',
  'REASSIGNED',
  'CANCELLED',
] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export const DELAY_REASONS = [
  'NONE',
  'PAYMENT_DELAY',
  'RESTAURANT_PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_SLOW',
  'OTHER',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export interface LatLng {
  lat: number;
  lng: number;
}
