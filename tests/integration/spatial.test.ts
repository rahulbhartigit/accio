import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { config } from '../../src/common/config.js';
import { redis } from '../../src/common/redis.js';
import { REDIS_KEYS, findNearestOnlineRiders } from '../../src/modules/locations/service.js';
import { cellKey, pruneSpatial, storeFix } from '../../src/modules/locations/spatial.js';

const ids: string[] = [];
const newId = () => {
  const id = randomUUID();
  ids.push(id);
  return id;
};
const lat = 28.6139;
const lng = 77.209;
const now = Date.now();
const original = { ...config };

afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(config, original);
  await pruneSpatial(ids, Number.MAX_SAFE_INTEGER);
  await redis.del(...ids.flatMap(id => [REDIS_KEYS.riderPos(id), REDIS_KEYS.onlineSince(id)]));
  ids.length = 0;
});

it('keeps the newest sequence under concurrent writes and resets it only at session expiry', async () => {
  const id = newId();
  const write = (sequence: number) => storeFix(id, { lat, lng, sequence }, now);
  await Promise.allSettled([4, 9, 8, 2, 7].map(write));
  expect(await redis.hget(REDIS_KEYS.riderPos(id), 'sequence')).toBe('9');
  await expect(write(9)).rejects.toThrow(/sequence/);
  await expect(storeFix(id, { lat, lng }, now)).rejects.toThrow(/sequence/);
  await redis.expire(REDIS_KEYS.onlineSince(id), 0);
  await write(0);
  expect(await redis.hget(REDIS_KEYS.riderPos(id), 'sequence')).toBe('0');
});

it('moves between H3 cells, finds adjacent riders, filters exact distance and matches Redis GEO', async () => {
  const id = newId();
  const near = newId();
  const outside = newId();
  const next = lat + 0.035;
  expect(cellKey(lat, lng)).not.toBe(cellKey(next, lng));
  await storeFix(id, {lat, lng}, now);
  await storeFix(id, {lat: next, lng}, now + 150_000);
  expect(await redis.zscore(cellKey(lat, lng), id)).toBeNull();
  expect(await redis.zscore(cellKey(next, lng), id)).not.toBeNull();
  await storeFix(near, {lat, lng}, now + 150_000);
  await storeFix(outside, {lat: lat + 0.05, lng}, now + 150_000);
  const search = () => findNearestOnlineRiders(lat,lng,4,null,now + 150_000);
  const globalSearch = vi.spyOn(redis, 'geosearch');
  const indexed = await search();
  expect(globalSearch).not.toHaveBeenCalled();
  expect(indexed.map(r => r.riderId)).toEqual([near,id]);
  config.H3_ENABLED = false;
  expect(await search()).toEqual(indexed);
  config.H3_ENABLED = true;
  expect(await pruneSpatial([id], now)).toBe(0);
  expect(await pruneSpatial([id], now + 150_000)).toBe(1);
  expect(await redis.zscore(cellKey(next, lng), id)).toBeNull();
});

it('preserves coverage during mixed-index rollout and city changes', async () => {
  const a = newId();
  const b = newId();
  config.H3_ENABLED = false;
  await storeFix(a, {lat,lng}, now);
  config.H3_ENABLED = true;
  await storeFix(b, {lat:lat+0.001,lng}, now);
  const search = () => findNearestOnlineRiders(lat,lng,1,null,now);
  expect((await search()).map(r => r.riderId)).toEqual([a,b]);
  const old = cellKey(lat + 0.001,lng);
  config.H3_CITY = 'next';
  await storeFix(b, {lat:lat+0.001,lng}, now);
  expect(await redis.zscore(old, b)).toBeNull();
  expect((await search()).map(r => r.riderId)).toEqual([a,b]);
});

it('rebuilds location state from the next ping after losing the Redis indexes and session', async () => {
  const id = newId();
  await storeFix(id, {lat,lng,sequence:5},now);
  await pruneSpatial([id],now);
  await redis.del(REDIS_KEYS.riderPos(id), REDIS_KEYS.onlineSince(id));
  expect(await findNearestOnlineRiders(lat,lng,1,null,now)).toHaveLength(0);
  await storeFix(id,{lat,lng,sequence:1},now+1);
  expect(await redis.zscore(cellKey(lat,lng),id)).not.toBeNull();
  expect((await findNearestOnlineRiders(lat,lng,1,null,now+1))[0]?.riderId).toBe(id);
});
