import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/common/errors.js';
import { ORDER_STATUSES, type OrderStatus } from '../../src/common/types.js';
import { isTransitionGraphLegal, validateTransition } from '../../src/modules/orders/state-machine.js';

const EXPECTED_LEGAL = new Set<string>([
  'PLACED->ACCEPTED',
  'PLACED->CANCELLED',
  'ACCEPTED->READY',
  'ACCEPTED->CANCELLED',
  'READY->PICKED_UP',
  'READY->CANCELLED',
  'PICKED_UP->DELIVERED',
  'PICKED_UP->CANCELLED',
]);

describe('Order state machine', () => {
  it('enforces the exact 6x6 legal transition graph', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const key = `${from}->${to}`;
        expect(isTransitionGraphLegal(from, to), key).toBe(EXPECTED_LEGAL.has(key));
        if (!EXPECTED_LEGAL.has(key)) {
          expect(() =>
            validateTransition({
              from,
              to,
              paymentStatus: 'SUCCEEDED',
              assignedRiderId: 'rider-1',
              customerId: 'cust-1',
              restaurantId: 'rest-1',
              actorId: 'admin-1',
              actorRole: 'admin',
            }),
          ).toThrowError(AppError);
        }
      }
    }
  });

  it('blocks PLACED -> ACCEPTED before payment succeeds with 409 PAYMENT_REQUIRED', () => {
    let caught: unknown;
    try {
      validateTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        paymentStatus: 'PENDING',
        assignedRiderId: null,
        customerId: 'cust-1',
        restaurantId: 'rest-1',
        actorId: 'rest-1',
        actorRole: 'restaurant',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).statusCode).toBe(409);
    expect((caught as AppError).code).toBe('PAYMENT_REQUIRED');
  });

  it('blocks READY -> PICKED_UP before rider assignment', () => {
    expect(() =>
      validateTransition({
        from: 'READY',
        to: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: null,
        customerId: 'cust-1',
        restaurantId: 'rest-1',
        actorId: 'admin-1',
        actorRole: 'admin',
      }),
    ).toThrow(/before a rider is assigned/);
  });

  it('allows customer to cancel READY only when unassigned', () => {
    expect(() =>
      validateTransition({
        from: 'READY',
        to: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: null,
        customerId: 'cust-1',
        restaurantId: 'rest-1',
        actorId: 'cust-1',
        actorRole: 'customer',
      }),
    ).not.toThrow();

    expect(() =>
      validateTransition({
        from: 'READY',
        to: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: 'rider-1',
        customerId: 'cust-1',
        restaurantId: 'rest-1',
        actorId: 'cust-1',
        actorRole: 'customer',
      }),
    ).toThrow(/after a rider has been assigned/);
  });

  it('enforces role ownership with 403 FORBIDDEN', () => {
    const cases: Array<{ from: OrderStatus; to: OrderStatus; actorId: string; role: 'customer' | 'restaurant' | 'rider' }> = [
      { from: 'PLACED', to: 'ACCEPTED', actorId: 'cust-1', role: 'customer' },
      { from: 'PLACED', to: 'ACCEPTED', actorId: 'other-rest', role: 'restaurant' },
      { from: 'READY', to: 'PICKED_UP', actorId: 'other-rider', role: 'rider' },
      { from: 'PICKED_UP', to: 'CANCELLED', actorId: 'rest-1', role: 'restaurant' },
      { from: 'PICKED_UP', to: 'CANCELLED', actorId: 'cust-1', role: 'customer' },
    ];
    for (const testCase of cases) {
      let caught: unknown;
      try {
        validateTransition({
          from: testCase.from,
          to: testCase.to,
          paymentStatus: 'SUCCEEDED',
          assignedRiderId: 'rider-1',
          customerId: 'cust-1',
          restaurantId: 'rest-1',
          actorId: testCase.actorId,
          actorRole: testCase.role,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).statusCode).toBe(403);
      expect((caught as AppError).code).toBe('FORBIDDEN');
    }
  });
});
