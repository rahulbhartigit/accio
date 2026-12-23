import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../../src/common/config.js';
import { rankRiders, type RiderStats } from '../../src/modules/dispatch/scoring.js';
import type { CandidateRider } from '../../src/modules/locations/service.js';

const now = 1_800_000_000_000;
const pickup = { lat: 0, lng: 0 };
const defaults = { ...config };
afterEach(() => { Object.assign(config, defaults); });

function rider(id: string, km: number, stats: Partial<RiderStats> = {}, secondsAgo = 0) {
  const geo: CandidateRider = {
    riderId: id, lat: km / 111.2, lng: 0, distanceKm: km, lastSeenMs: now - secondsAgo * 1000,
  };
  const row: RiderStats = {
    id, idle_since: new Date(now), active_load: 0, capacity: 2, accepted: 0, outcomes: 0, stops: null, ...stats,
  };
  return { geo, row };
}

function rank(...riders: ReturnType<typeof rider>[]) {
  return rankRiders(pickup, riders.map(r => r.geo), riders.map(r => r.row),
    new Map(riders.map(r => [r.row.id, now - 3600_000])), 3, now);
}

describe('weighted dispatch scoring', () => {
  it('prefers an idle alternative just across the boundary, but respects the ETA budget', () => {
    const busy = rider('busy', 2.9, { active_load: 1 });
    expect(rank(busy, rider('idle', 3.1))[0]?.id).toBe('idle');
    expect(rank(busy, rider('idle', 4.5))[0]?.id).toBe('busy');
    config.DISPATCH_IDLE_ETA_TOLERANCE_MIN = 0;
    expect(rank(busy, rider('idle', 3.1))[0]?.id).toBe('busy');
  });

  it('keeps the current radius when it has an idle rider and skips stale and full riders', () => {
    const ranked = rank(rider('full', 0.1, { active_load: 2 }), rider('idle', 1),
      rider('stale', 0.2, {}, 61), rider('outside', 3.2), rider('busy-outside', 3.3, { active_load: 1 }));
    expect(ranked.map(r => r.id)).toEqual(['idle']);
  });

  it('smooths cold starts and ignores distance when only acceptance has weight', () => {
    Object.assign(config, {
      DISPATCH_WEIGHT_ETA: 0, DISPATCH_WEIGHT_LOAD: 0, DISPATCH_WEIGHT_IDLE: 0,
      DISPATCH_WEIGHT_FRESHNESS: 0, DISPATCH_WEIGHT_DETOUR: 0, DISPATCH_WEIGHT_ACCEPTANCE: 0.25,
      DISPATCH_PREFER_IDLE: false,
    });
    const ranked = rank(rider('new', 0.1), rider('accepted', 2, { outcomes: 1, accepted: 1 }),
      rider('declined', 0.05, { outcomes: 1 }));
    expect(ranked.map(r => r.id)).toEqual(['accepted', 'new', 'declined']);
    expect(ranked[1]?.acceptance).toBe(0.8);
    expect(ranked[2]?.score).toBeCloseTo(1 - 4 / 6);
  });

  it('uses the longest eligible idle period after 15 minutes and discounts time offline', () => {
    const short = rider('short', 0.2, { idle_since: new Date(now - 16 * 60_000) });
    const long = rider('long', 0.7, { idle_since: new Date(now - 25 * 60_000) });
    expect(rank(short, long)[0]?.id).toBe('long');
    const [back] = rankRiders(pickup, [long.geo], [long.row], new Map([['long', now - 60_000]]), 3, now);
    expect(back?.idleMinutes).toBe(1);
  });

  it('penalizes an extra trip away from an existing stop and clamps the detour', () => {
    const away = rider('a', 1, { active_load: 1, stops: [{ lat: 0.02, lng: 0 }] });
    const along = rider('b', 1, { active_load: 1, stops: [{ lat: -0.02, lng: 0 }] });
    expect(rank(away, along).map(r => r.id)).toEqual(['b']);
    config.DISPATCH_MAX_DETOUR_MIN = 10;
    const ranked = rank(away, along);
    expect(ranked[0]?.id).toBe('b');
    expect(ranked[0]?.detour).toBeCloseTo(0);
    expect(ranked[1]?.factors.detour).toBe(1);
  });

  it('breaks ties deterministically, favors fresh GPS and lower utilization', () => {
    expect(rank(rider('b', 1), rider('a', 1))[0]?.id).toBe('a');
    expect(rank(rider('a', 1, {}, 50), rider('b', 1))[0]?.id).toBe('b');
    expect(rank(rider('a', 1, { active_load: 1 }), rider('b', 1, { active_load: 1, capacity: 4 }))[0]?.id).toBe('b');
  });
});
