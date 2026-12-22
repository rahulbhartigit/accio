import { describe, expect, it } from 'vitest';
import { classifyOrderDelay } from '../../src/modules/support-ai/delay-classifier.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1_000);

describe('Delay-reason classifier', () => {
  it('classifies PAYMENT_DELAY when PLACED + PENDING > 180s', () => {
    const res = classifyOrderDelay({
      status: 'PLACED',
      paymentStatus: 'PENDING',
      dispatchState: 'IDLE',
      assignedRiderId: null,
      prepEtaMinutes: 10,
      expiredOffersCount: 0,
      riderOnline: null,
      createdAt: ago(240),
      acceptedAt: null,
      readyAt: null,
      assignedAt: null,
      pickedUpAt: null,
      nowMs: NOW,
    });
    expect(res.primaryReason).toBe('PAYMENT_DELAY');
    expect(res.confidence).toBe(1.0);
  });

  it('classifies NO_RIDER_AVAILABLE when READY unassigned and escalated or >=2 expired offers', () => {
    const res = classifyOrderDelay({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      dispatchState: 'SEARCHING',
      assignedRiderId: null,
      prepEtaMinutes: 10,
      expiredOffersCount: 2,
      riderOnline: null,
      createdAt: ago(300),
      acceptedAt: ago(200),
      readyAt: ago(30),
      assignedAt: null,
      pickedUpAt: null,
      nowMs: NOW,
    });
    expect(res.primaryReason).toBe('NO_RIDER_AVAILABLE');
  });

  it('classifies RESTAURANT_PREP_DELAY when prep exceeds eta + 300s', () => {
    const res = classifyOrderDelay({
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      dispatchState: 'IDLE',
      assignedRiderId: null,
      prepEtaMinutes: 10,
      expiredOffersCount: 0,
      riderOnline: null,
      createdAt: ago(1_200),
      acceptedAt: ago(1_000),
      readyAt: null,
      assignedAt: null,
      pickedUpAt: null,
      nowMs: NOW,
    });
    expect(res.primaryReason).toBe('RESTAURANT_PREP_DELAY');
  });

  it('classifies RIDER_SLOW when assigned rider goes offline', () => {
    const res = classifyOrderDelay({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      dispatchState: 'ASSIGNED',
      assignedRiderId: 'r1',
      prepEtaMinutes: 10,
      expiredOffersCount: 0,
      riderOnline: false,
      createdAt: ago(600),
      acceptedAt: ago(500),
      readyAt: ago(300),
      assignedAt: ago(250),
      pickedUpAt: ago(100),
      nowMs: NOW,
    });
    expect(res.primaryReason).toBe('RIDER_SLOW');
  });

  it('classifies NONE when order is on track', () => {
    const res = classifyOrderDelay({
      status: 'PLACED',
      paymentStatus: 'PENDING',
      dispatchState: 'IDLE',
      assignedRiderId: null,
      prepEtaMinutes: 10,
      expiredOffersCount: 0,
      riderOnline: null,
      createdAt: ago(30),
      acceptedAt: null,
      readyAt: null,
      assignedAt: null,
      pickedUpAt: null,
      nowMs: NOW,
    });
    expect(res.primaryReason).toBe('NONE');
  });
});
