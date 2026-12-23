import { config } from '../../common/config.js';
import type { LatLng } from '../../common/types.js';
import { travelMinutes } from '../locations/eta.js';
import type { CandidateRider } from '../locations/service.js';

export interface RiderStats {
  id: string;
  active_load: number;
  capacity: number;
  idle_since: Date;
  accepted: number;
  outcomes: number;
  stops: LatLng[] | null;
}

export function dispatchWeights() {
  return {
    eta: config.DISPATCH_WEIGHT_ETA,
    load: config.DISPATCH_WEIGHT_LOAD,
    detour: config.DISPATCH_WEIGHT_DETOUR,
    idle: config.DISPATCH_WEIGHT_IDLE,
    acceptance: config.DISPATCH_WEIGHT_ACCEPTANCE,
    freshness: config.DISPATCH_WEIGHT_FRESHNESS,
  };
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function rankRiders(
  pickup: LatLng,
  candidates: CandidateRider[],
  stats: RiderStats[],
  sessions: Map<string, number>,
  radiusKm: number,
  now = Date.now(),
) {
  const byId = new Map(stats.map(row => [row.id, row]));
  const weights = dispatchWeights();
  const total = Object.values(weights).reduce((sum, w) => sum + w, 0);
  const scored = [];
  let bestEta = Infinity;
  let hasLocalIdle = false;

  for (const rider of candidates) {
    const row = byId.get(rider.riderId);
    const age = (now - rider.lastSeenMs) / 1000;
    if (!row || row.active_load >= row.capacity || age > config.RIDER_OFFLINE_THRESHOLD_SECONDS) continue;
    const idle = row.active_load === 0;
    const local = rider.distanceKm <= radiusKm;
    // Look beyond this radius only for an idle alternative.
    if (!local && !idle) continue;
    if (local && idle) hasLocalIdle = true;

    const eta = travelMinutes(rider, pickup);
    const since = Math.max(row.idle_since.getTime(), sessions.get(row.id) ?? now);
    const idleMinutes = idle ? Math.max(0, (now - since) / 60_000) : 0;
    // Beta(4,1) prior prevents one response from dominating a new rider's score.
    const acceptance = (4 + row.accepted) / (5 + row.outcomes);
    // Extra travel if we insert the pickup before an existing next stop.
    let detour = 0;
    for (const stop of row.stops ?? []) {
      detour = Math.max(detour, eta + travelMinutes(pickup, stop) - travelMinutes(rider, stop));
    }
    const factors = {
      eta: clamp(eta / 15), load: row.active_load / row.capacity,
      detour: clamp(detour / 5), idle: 1 - clamp(idleMinutes / 15),
      acceptance: 1 - acceptance, freshness: clamp(age / config.RIDER_OFFLINE_THRESHOLD_SECONDS),
    };
    const score = (Object.keys(weights) as Array<keyof typeof weights>)
      .reduce((sum, key) => sum + factors[key] * weights[key], 0) / total;
    bestEta = Math.min(bestEta, eta);
    scored.push({ id: row.id, local, idle, eta, idleMinutes, acceptance, detour, score, factors, load: row.active_load });
  }

  const ranked = scored.filter(r => r.local || !hasLocalIdle).map(r => {
    const preferred = config.DISPATCH_PREFER_IDLE && r.idle && r.eta <= bestEta + config.DISPATCH_IDLE_ETA_TOLERANCE_MIN;
    // Long-idle riders within the ETA budget get first refusal. Outside
    // that budget keep idle candidates as fallbacks behind faster riders.
    const priority = !config.DISPATCH_PREFER_IDLE ? 0
      : preferred ? (r.idleMinutes >= 15 ? 0 : 1) : r.idle ? 3 : 2;
    return { ...r, preferred, priority };
  });
  ranked.sort((a, b) => a.priority - b.priority ||
    (a.priority === 0 && a.preferred ? b.idleMinutes - a.idleMinutes : 0) ||
    a.score - b.score || a.eta - b.eta || b.idleMinutes - a.idleMinutes || a.id.localeCompare(b.id));
  return ranked;
}
