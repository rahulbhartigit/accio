import { haversineKm } from '../locations/eta.js';
import { config } from '../../common/config.js';

interface Pickup {
  id: string;
  pickup_lat: number;
  pickup_lng: number;
}

// Input is already in READY time and ID order. Even if a concurrent retry
// expands a search, no two overlapping areas may race for the last slot.
export async function runFallbacks(orders: Pickup[], dispatch: (id: string) => Promise<unknown>) {
  const radius = Math.max(config.DISPATCH_INITIAL_RADIUS_KM, ...config.DISPATCH_RADIUS_STEPS_KM);
  const diameter = 2 * radius;
  const scheduled: { point: {lat:number; lng:number}; done: Promise<unknown> }[] = [];
  for (const order of orders) {
    const point = {lat: order.pickup_lat, lng: order.pickup_lng};
    const dependencies = scheduled
      .filter(previous => haversineKm(point, previous.point) <= diameter)
      .map(previous => previous.done);
    const done = Promise.all(dependencies).then(() => dispatch(order.id));
    scheduled.push({point, done});
  }

  // Keep the batch active until independent transactions have settled, even
  // when one fails. BullMQ may then safely retry the idempotent jobs.
  const results = await Promise.allSettled(scheduled.map(entry => entry.done));
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}
