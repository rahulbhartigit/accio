import type { Role } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import type { OrderStatus, PaymentStatus } from '../../common/types.js';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface TransitionContext {
  from: OrderStatus;
  to: OrderStatus;
  paymentStatus: PaymentStatus;
  assignedRiderId: string | null;
  customerId: string;
  restaurantId: string;
  actorId: string;
  actorRole: Role;
}

export function isTransitionGraphLegal(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function validateTransition(ctx: TransitionContext): void {
  const { from, to, paymentStatus, assignedRiderId, customerId, restaurantId, actorId, actorRole } = ctx;

  // Check role/ownership authorization first so wrong callers always get 403
  if (to === 'ACCEPTED' || to === 'READY') {
    if (actorRole !== 'admin' && !(actorRole === 'restaurant' && actorId === restaurantId)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant or an admin may perform this transition');
    }
  } else if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (actorRole !== 'admin' && !(actorRole === 'rider' && actorId === assignedRiderId)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or an admin may perform this transition');
    }
  } else if (to === 'CANCELLED') {
    const isOwnerCustomer = actorRole === 'customer' && actorId === customerId;
    const isOwnerRestaurant = actorRole === 'restaurant' && actorId === restaurantId;
    if (actorRole !== 'admin' && !isOwnerCustomer && !isOwnerRestaurant) {
      throw new AppError(403, 'FORBIDDEN', 'You are not allowed to cancel this order');
    }
    if (from === 'PICKED_UP' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only an admin may cancel an order after pickup');
    }
  }

  // Validate state transition graph
  if (!isTransitionGraphLegal(from, to)) {
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed: ALLOWED_TRANSITIONS[from] },
    );
  }

  // Preconditions
  if (from === 'PLACED' && to === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds',
      { payment_status: paymentStatus },
    );
  }

  if (from === 'READY' && to === 'PICKED_UP' && !assignedRiderId) {
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      'Cannot pick up an order before a rider is assigned',
      { from, to, allowed: ALLOWED_TRANSITIONS[from] },
    );
  }

  if (from === 'READY' && to === 'CANCELLED' && actorRole === 'customer' && assignedRiderId !== null) {
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      'Customer cannot cancel an order after a rider has been assigned',
      { from, to, assigned_rider_id: assignedRiderId },
    );
  }
}
