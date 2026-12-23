import { config } from '../../common/config.js';
import type { LatLng } from '../../common/types.js';
import type { CandidateRider } from '../locations/service.js';
import type { RiderStats } from './scoring.js';

export interface RoadTimes {
  pickup: number;
  stops: Map<string, { direct: number; viaPickup: number }>;
}

const cache = new Map<string, { expires: number; value: RoadTimes }>();
const point = (p: LatLng) => [p.lng.toFixed(5), p.lat.toFixed(5)].join(',');

export async function roadTimes(pickup: LatLng, candidates: CandidateRider[], stats: RiderStats[], radius: number) {
  const result = new Map<string, RoadTimes>();
  if (!config.OSRM_URL) return result;
  const rows = new Map(stats.map(r => [r.id, r]));
  const eligible = candidates.filter(c => {
    const row = rows.get(c.riderId);
    return row && row.active_load < row.capacity && (!row.active_load || c.distanceKm <= radius);
  });
  // Include idle alternatives even when all the closest riders are busy.
  const sorted = eligible.sort((a,b) => {
    const cost = (r: CandidateRider) => r.distanceKm + rows.get(r.riderId)!.active_load * 0.5;
    return cost(a) - cost(b);
  });
  const shortlist = sorted.slice(0, config.OSRM_SHORTLIST);
  const idle = sorted.find(c => !rows.get(c.riderId)!.active_load);
  if (idle && !shortlist.includes(idle)) shortlist[shortlist.length - 1] = idle;

  const destination = point(pickup);
  const pending = [];
  const coords = new Set([destination]);
  for (const rider of shortlist) {
    const stops = (rows.get(rider.riderId)!.stops ?? []).map(point);
    const origin = point(rider);
    const key = [config.OSRM_URL, config.OSRM_MAX_SNAP_METERS, origin, destination, ...stops].join('|');
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
      result.set(rider.riderId, hit.value);
      continue;
    }
    if (coords.size + stops.length + 1 > 100) continue;
    pending.push({ id: rider.riderId, key, origin, stops });
    coords.add(origin);
    for (const stop of stops) coords.add(stop);
  }
  if (!pending.length) return result;
  const points = [...coords];
  const sources = [...new Set([destination, ...pending.map(p => p.origin)])];
  const targets = [...new Set([destination, ...pending.flatMap(p => p.stops)])];
  const indices = (items: string[]) => items.map(p => points.indexOf(p)).join(';');
  const url = config.OSRM_URL.replace(/\/$/, '') + '/table/v1/driving/' + points.join(';') +
    '?sources=' + indices(sources) + '&destinations=' + indices(targets);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(config.OSRM_TIMEOUT_MS), redirect: 'error' });
    if (!response.ok) return result;
    type Waypoint = { distance: number };
    const body = await response.json() as {
      code: string; durations: unknown[][]; sources?: Waypoint[]; destinations?: Waypoint[];
    };
    if (body.code !== 'Ok' || !Array.isArray(body.durations)) return result;
    const minutes = (from: string, to: string) => {
      const i = sources.indexOf(from);
      const j = targets.indexOf(to);
      // A graph for another region may snap a rider hundreds of km to its boundary.
      // Some table providers omit both waypoint arrays.
      if (body.sources !== undefined || body.destinations !== undefined) {
        for (const distance of [body.sources?.[i]?.distance,body.destinations?.[j]?.distance]) {
          if (typeof distance !== 'number' || !Number.isFinite(distance) ||
              distance < 0 || distance > config.OSRM_MAX_SNAP_METERS) return NaN;
        }
      }
      const seconds = body.durations[i]?.[j];
      return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds / 60 : NaN;
    };
    for (const p of pending) {
      const value: RoadTimes = { pickup: minutes(p.origin, destination), stops: new Map() };
      if (!Number.isFinite(value.pickup)) continue;
      for (const stop of p.stops) {
        const direct = minutes(p.origin, stop);
        const viaPickup = minutes(destination, stop);
        if (Number.isFinite(direct + viaPickup)) value.stops.set(stop, { direct, viaPickup });
      }
      if (value.stops.size !== new Set(p.stops).size) continue;
      result.set(p.id, value);
      if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
      cache.set(p.key, { value, expires: Date.now() + 30_000 });
    }
  } catch {
    // Timeout, unavailable provider or malformed response. Keep valid cache hits.
  }
  return result;
}
export { point as routePoint };
