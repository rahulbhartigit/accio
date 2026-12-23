import { config } from '../../common/config.js';
import type { LatLng } from '../../common/types.js';
import { travelMinutes } from '../locations/eta.js';

export type Stop = LatLng & { readyMs?: number | null; dropoff?: LatLng };

// Insert the proposed pickup first, then collect remaining meals oldest
// first. Try inserting the new delivery at each position in the drop queue.
// All comparisons use the same local estimator, independently of road scoring.
export function feasibleTrip(rider: LatLng, pickup: LatLng, dropoff: LatLng, stops: Stop[], now: number) {
  const waiting = stops.filter(s => s.readyMs != null).sort((a,b) => a.readyMs! - b.readyMs!);
  const drops = stops.filter(s => s.readyMs == null).map(s => ({
    point: s, deadline: travelMinutes(rider,s) + config.DISPATCH_MAX_DETOUR_MIN,
  }));
  let elapsed = travelMinutes(rider,pickup);
  let last = pickup;
  for (const stop of waiting) {
    elapsed += travelMinutes(last,stop);
    if (elapsed + (now-stop.readyMs!)/60_000 > config.DISPATCH_MAX_FOOD_WAIT_MIN) return false;
    if (stop.dropoff) drops.push({
      point: stop.dropoff,
      deadline: travelMinutes(rider,stop) + travelMinutes(stop,stop.dropoff) + config.DISPATCH_MAX_DETOUR_MIN,
    });
    last = stop;
  }
  drops.sort((a,b) => a.deadline-b.deadline);
  const proposed = { point: dropoff,
    deadline: travelMinutes(rider,pickup) + travelMinutes(pickup,dropoff) + config.DISPATCH_MAX_DETOUR_MIN };
  for (let index=0; index<=drops.length; index++) {
    const route = [...drops];
    route.splice(index,0,proposed);
    let time = elapsed;
    let pos = last;
    if (route.every(d => {
      time += travelMinutes(pos,d.point);
      pos = d.point;
      return time <= d.deadline;
    })) return true;
  }
  return false;
}
