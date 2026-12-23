import { rankRiders } from '../src/modules/dispatch/scoring.js';
import { haversineKm } from '../src/modules/locations/eta.js';

// With all riders idle, equal GPS freshness and no history, Phase 6 ranks
// purely by Haversine ETA. Feed known times directly to isolate ranking.
const n = 200;
const now = Date.now();
const results = ['distance', 'road'].map(strategy => ({ strategy, fastest: 0, meanSeconds: 0, meanRegretSeconds: 0 }));
for (let i = 0; i < n; i++) {
  const pickup = { lat: 28.606 + i * 0.0001, lng: 77.2085 };
  const riders = [
    { lat: pickup.lat, lng: 77.2095 },
    { lat: pickup.lat + 0.002, lng: 77.2085 },
  ].map((p, index) => ({ ...p, riderId: String(index), distanceKm: haversineKm(pickup, p), lastSeenMs: now }));
  const stats = riders.map(r => ({id:r.riderId, active_load:0, capacity:2, idle_since:new Date(now), accepted:0, outcomes:0, stops:null}));
  // 98 m east/west plus travel to and from the only bridge vs 222 m north.
  const times = [98 + 222000 * Math.abs(pickup.lat - 28.62), 222].map(m => Math.round(m * 3.6 / 25));
  const roads = new Map(times.map((t, j) => [String(j), {pickup:t / 60, stops:new Map()}]));
  for (const row of results) {
    const [choice] = rankRiders(pickup,riders,stats,new Map(),3,now,row.strategy === 'road' ? roads : undefined);
    const seconds = times[Number(choice!.id)]!;
    const regret = seconds - Math.min(...times);
    if (!regret) row.fastest++;
    row.meanSeconds += seconds / n;
    row.meanRegretSeconds += regret / n;
  }
}
console.table(results.map(row => ({
  ...row, meanSeconds: +row.meanSeconds.toFixed(2), meanRegretSeconds: +row.meanRegretSeconds.toFixed(2),
})));
