import {it,expect} from 'vitest';
import {config} from '../../src/common/config.js';
import {roadTimes} from '../../src/modules/dispatch/routing.js';
import {rankRiders} from '../../src/modules/dispatch/scoring.js';

// Requires a local Monaco graph. Never send application coordinates off-host.
it.runIf(process.env.TEST_MONACO_OSRM === 'true')('uses the local Monaco driving table and rejects out-of-region pickups',async () => {
  const original={...config};
  try {
    config.OSRM_URL='http://127.0.0.1:5001';
    config.OSRM_TIMEOUT_MS=2000;
    const now=Date.now();
    const pickup={lat:43.7384,lng:7.4246};
    const riders=[
      {riderId:'a',lat:43.7405,lng:7.4275,distanceKm:0.33,lastSeenMs:now},
      {riderId:'b',lat:43.7312,lng:7.4178,distanceKm:0.97,lastSeenMs:now},
    ];
    const stats=riders.map(({riderId:id})=>({id,capacity:1,active_load:0,idle_since:new Date(now),accepted:0,outcomes:0,stops:null}));
    const roads=await roadTimes(pickup,riders,stats,3);
    expect(roads.size).toBe(2);
    const ranked=rankRiders(pickup,riders,stats,new Map(),3,now,roads);
    expect(ranked.map(r=>r.source)).toEqual(['road','road']);
    expect(ranked[0]!.eta).toBeGreaterThan(0);
    expect(ranked[0]!.eta).toBeLessThan(ranked[1]!.eta);
    expect((await roadTimes({lat:28.6139,lng:77.209},riders,stats,3)).size).toBe(0);
  } finally { Object.assign(config,original); }
});
