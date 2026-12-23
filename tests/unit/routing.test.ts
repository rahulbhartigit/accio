import { afterEach, expect, it, vi } from 'vitest';
import { config } from '../../src/common/config.js';
import { roadTimes } from '../../src/modules/dispatch/routing.js';
import { rankRiders, type RiderStats } from '../../src/modules/dispatch/scoring.js';

const original = { ...config };
const now = Date.now();
const pickup = { lat: 28, lng: 77 };
const riders = [1,2,3].map(i => ({
  riderId: String(i), lat: 28 + i * 0.005, lng: 77, distanceKm: 0.55*i, lastSeenMs: now,
}));
const stats: RiderStats[] = riders.map(r => ({
  id: r.riderId, active_load: 0, capacity: 2, idle_since: new Date(now), accepted: 0, outcomes: 0, stops: null,
}));
const route = () => roadTimes(pickup, riders, stats, 3);
const response = (durations: unknown) => Response.json({ code: 'Ok', durations });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(config, original);
});

it('requests a bounded matrix in lng,lat order and ranks across a road barrier, then reuses cached legs', async () => {
  config.OSRM_URL = 'http://route.test';
  config.OSRM_SHORTLIST = 2;
  const fetch = vi.fn(async () => response([[0],[600],[120]]));
  vi.stubGlobal('fetch',fetch);
  const result = await route();
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('77.00000,28.00500;77.00000,28.01000?sources=0;1;2&destinations=0'),expect.anything());
  expect(result.size).toBe(2);
  expect(rankRiders(pickup,riders,stats,new Map(),3,now,result)[0]).toMatchObject({id:'2',eta:2,source:'road'});
  expect(await route()).toEqual(result);
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
  await route();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('uses road legs to block an excessive detour and rejects old food on either order', async () => {
  config.OSRM_URL = 'http://busyroutes.test';
  const row = { ...stats[0]!, active_load: 1, stops: [{ lat: 28.006, lng: 77, readyMs: now }] };
  vi.stubGlobal('fetch', async () => response([[0,300],[120,30]]));
  const roads = await roadTimes(pickup, riders, [row], 3);
  expect(roads.size).toBe(1);
  expect(rankRiders(pickup,riders,[row],new Map(),3,now,roads)).toHaveLength(0);
  expect(rankRiders(pickup,riders,[row],new Map(),3,now)).toHaveLength(1);
  const old = now - 20*60_000;
  expect(rankRiders(pickup,riders,[row],new Map(),3,now,new Map(),old)).toHaveLength(0);
  row.stops[0]!.readyMs = old;
  expect(rankRiders(pickup,riders,[row],new Map(),3,now)).toHaveLength(0);
  expect(rankRiders(pickup,riders,stats,new Map(),3,now,new Map(),old)).toHaveLength(3);
});

it.each(['timeout','malformed','unavailable','null'])('falls back to distance on %s routing',async failure => {
  config.OSRM_URL = 'http://failed.test';
  config.OSRM_TIMEOUT_MS = 10;
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    if (failure === 'timeout') return new Promise((_,reject) => options.signal!.addEventListener('abort',reject));
    if (failure === 'malformed') return new Response('not json');
    if (failure === 'null') return response([[0],[null],[-10],['1']]);
    return new Response(null,{status:503});
  });
  const roads = await route();
  expect(roads.size).toBe(0);
  expect(rankRiders(pickup,riders,stats,new Map(),3,now,roads)[0]).toMatchObject({id:'1',source:'distance'});
});

it('excludes remote snaps individually and rejects a pickup outside the graph',async () => {
  config.OSRM_URL='http://snap.test';
  const table = (pickupDistance:number) => Response.json({
    code:'Ok',durations:[[0],[1],[120],[60]],
    sources:[0,201,30,500].map(distance=>({distance})),destinations:[{distance:pickupDistance}],
  });
  vi.stubGlobal('fetch',async ()=>table(10));
  expect([...(await route()).keys()]).toEqual(['2']);
  config.OSRM_URL='http://pickup.test';
  vi.stubGlobal('fetch',async ()=>table(201));
  expect((await route()).size).toBe(0);
});
