import { describe, expect, it } from 'vitest';
import { computeEta, haversineKm } from '../../src/modules/locations/eta.js';

const PICKUP = { lat: 28.6139, lng: 77.2090 };
const DROPOFF = { lat: 28.6289, lng: 77.2190 };

describe('ETA calculation', () => {
  it('computes reasonable haversine distances', () => {
    expect(haversineKm(PICKUP, PICKUP)).toBeCloseTo(0, 6);
    const d = haversineKm(PICKUP, DROPOFF);
    expect(d).toBeGreaterThan(1.5);
    expect(d).toBeLessThan(2.5);
  });

  it('returns 0 for DELIVERED and null for CANCELLED', () => {
    expect(computeEta({ status: 'DELIVERED', pickup: PICKUP, dropoff: DROPOFF }).etaMinutes).toBe(0);
    expect(computeEta({ status: 'CANCELLED', pickup: PICKUP, dropoff: DROPOFF }).etaMinutes).toBeNull();
  });

  it('clamps active order ETAs strictly inside [1, 120]', () => {
    const veryClose = computeEta({
      status: 'PICKED_UP',
      pickup: PICKUP,
      dropoff: PICKUP,
      riderLocation: PICKUP,
      assignedRiderId: 'r1',
    });
    expect(veryClose.etaMinutes).toBe(1);

    const veryFar = computeEta({
      status: 'PICKED_UP',
      pickup: PICKUP,
      dropoff: { lat: 12.9716, lng: 77.5946 },
      riderLocation: PICKUP,
      assignedRiderId: 'r1',
    });
    expect(veryFar.etaMinutes).toBe(120);
  });

  it('decreases ETA smoothly as rider approaches customer', () => {
    const far = computeEta({
      status: 'PICKED_UP',
      pickup: PICKUP,
      dropoff: DROPOFF,
      riderLocation: { lat: 28.6100, lng: 77.2050 },
      assignedRiderId: 'r1',
    });
    const closer = computeEta({
      status: 'PICKED_UP',
      pickup: PICKUP,
      dropoff: DROPOFF,
      riderLocation: { lat: 28.6220, lng: 77.2140 },
      assignedRiderId: 'r1',
      previousEtaMinutes: far.etaMinutes,
      previousPhase: far.phase,
      previousDistanceKm: far.distanceKm,
    });
    expect(closer.etaMinutes).not.toBeNull();
    expect(closer.etaMinutes!).toBeLessThanOrEqual(far.etaMinutes!);
  });

  it('marks staleLocation when assigned rider position is missing', () => {
    const res = computeEta({
      status: 'PICKED_UP',
      pickup: PICKUP,
      dropoff: DROPOFF,
      riderLocation: null,
      assignedRiderId: 'r1',
      previousEtaMinutes: 7.5,
    });
    expect(res.staleLocation).toBe(true);
    expect(res.etaMinutes).toBe(7.5);
  });
});
