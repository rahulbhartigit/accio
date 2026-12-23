import { latLngToCell, polygonToCellsExperimental, POLYGON_TO_CELLS_FLAGS } from 'h3-js';
import { config } from '../../common/config.js';
import { redis } from '../../common/redis.js';
import { AppError } from '../../common/errors.js';
import { REDIS_KEYS } from './keys.js';
import type { RiderLocationInput } from './service.js';

const resolution = 7;
const prefix = () => 'riders:h3:' + config.H3_CITY + ':';
export const cellKey = (lat: number, lng: number) => prefix() + latLngToCell(lat, lng, resolution);
const membership = 'riders:h3:membership';

// Validate against the latest accepted fix and publish all location indexes in
// one Redis operation. No write (including TTL renewal) precedes validation.
const ingest = `
local id, now, ts, seq = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local lat, lng, ttl = tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
local seed = ARGV[8] == '1'
local prev = redis.call('HMGET',KEYS[1],'fix_ms','sequence','lat','lng','flushed_at_ms','ts_ms')
local active = redis.call('EXISTS',KEYS[4]) == 1
if not seed then
  if ts < now - ttl*1000 or ts > now + 5000 then return 'timestamp outside allowed window' end
  if prev[6] and now < tonumber(prev[6]) then return 'older receipt time' end
  if prev[1] then
    local dt = ts - tonumber(prev[1])
    if dt < 0 or (dt == 0 and ARGV[14] == '1') then return 'older or duplicate timestamp' end
    if active and prev[2] and (not seq or seq <= tonumber(prev[2])) then return 'missing or older sequence' end
    local rad = math.pi/180
    local a = math.sin((lat-tonumber(prev[3]))*rad/2)^2 +
      math.cos(lat*rad)*math.cos(tonumber(prev[3])*rad)*math.sin((lng-tonumber(prev[4]))*rad/2)^2
    local meters = 12742000*math.asin(math.min(1,math.sqrt(a)))
    if meters > 30 + tonumber(ARGV[9])*dt/3600 then return 'implausible movement' end
  end
end
local old = redis.call('HGET',KEYS[5],id)
if old and old ~= ARGV[10] then
  redis.call('ZREM',old,id)
  redis.call('SREM',string.match(old, '^(.+:)')..'members',id)
end
if ARGV[10] ~= '' then
  redis.call('GEOADD',ARGV[10],lng,lat,id)
  redis.call('SADD',KEYS[6],id)
  redis.call('HSET',KEYS[5],id,ARGV[10])
else redis.call('HDEL',KEYS[5],id) end
redis.call('GEOADD',KEYS[2],lng,lat,id)
redis.call('ZADD',KEYS[3],now,id)
redis.call('SET',KEYS[4],now,'NX','EX',ttl)
redis.call('EXPIRE',KEYS[4],ttl)
redis.call('HSET',KEYS[1],'lat',ARGV[5],'lng',ARGV[6],'ts_ms',ARGV[2])
if seed then
  redis.call('HDEL',KEYS[1],'fix_ms','sequence')
  redis.call('HSET',KEYS[1],'flushed_at_ms',ARGV[2])
else
  redis.call('HSET',KEYS[1],'fix_ms',ARGV[3])
  if seq then redis.call('HSET',KEYS[1],'sequence',ARGV[4])
  else redis.call('HDEL',KEYS[1],'sequence') end
  for i,name in ipairs({'heading','speed_kmh','accuracy_m'}) do
    if ARGV[10+i] ~= '' then redis.call('HSET',KEYS[1],name,ARGV[10+i]) end
  end
end
redis.call('EXPIRE',KEYS[1],math.max(300,ttl))
return tonumber(prev[5]) or 0
`;

export async function storeFix(id: string, input: RiderLocationInput, now: number, seed = false) {
  const { lat, lng } = input;
  if (Math.abs(lat) > 85.05112878 || Math.abs(lng) > 180 ||
      (input.speed_kmh ?? 0) > config.GPS_MAX_SPEED_KMH || (input.accuracyM ?? 0) > config.GPS_MAX_ACCURACY_M) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid GPS coordinates, speed or accuracy');
  }
  const result = await redis.eval(ingest, 6, REDIS_KEYS.riderPos(id), REDIS_KEYS.ridersGeo,
    REDIS_KEYS.ridersLastSeen, REDIS_KEYS.onlineSince(id), membership, prefix() + 'members',
    id, now, input.timestampMs ?? now, input.sequence ?? '', lat, lng, config.RIDER_OFFLINE_THRESHOLD_SECONDS,
    seed ? 1 : 0, config.GPS_MAX_SPEED_KMH, config.H3_ENABLED ? cellKey(lat, lng) : '',
    input.heading ?? '', input.speed_kmh ?? '', input.accuracyM ?? '', input.timestampMs === undefined ? 0 : 1);
  if (typeof result === 'string') throw new AppError(400, 'VALIDATION_ERROR', result);
  return Number(result);
}

const coverCache = new Map<string, string[]>();
function cover(lat: number, lng: number, km: number) {
  const key = [prefix(), lat, lng, km].join('/');
  const cached = coverCache.get(key);
  if (cached) return cached;
  const dy = km / 110;
  const dx = dy / Math.cos((Math.abs(lat) + dy) * Math.PI / 180);
  if (km > 20 || Math.abs(lat) > 70 || Math.abs(lng) + dx >= 180) return [];
  const cells = polygonToCellsExperimental([
    [lat-dy,lng-dx], [lat-dy,lng+dx], [lat+dy,lng+dx], [lat+dy,lng-dx],
  ], resolution, POLYGON_TO_CELLS_FLAGS.containmentOverlapping!).map(cell => prefix() + cell);
  if (coverCache.size >= 256) coverCache.clear();
  coverCache.set(key, cells);
  return cells;
}

type Hit = [string, string, [string, string]];
export async function nearby(lat: number, lng: number, km: number): Promise<Hit[]> {
  const cells = config.H3_ENABLED ? cover(lat, lng, km) : [];
  const args = ['FROMLONLAT', lng, lat, 'BYRADIUS', km, 'km', 'ASC', 'WITHDIST', 'WITHCOORD'] as const;
  if (cells.length) {
    // During rollout or a city change, use the global index until all
    // positions are represented. Exact radius checks run inside each cell.
    const hits = await redis.eval(`
      if redis.call('SCARD',KEYS[1]) ~= redis.call('ZCARD',KEYS[2]) then return false end
      local result = {}
      for i=3,#KEYS do
        local rows = redis.call('GEOSEARCH',KEYS[i],unpack(ARGV))
        for _,row in ipairs(rows) do table.insert(result,row) end
      end
      return result`, 2 + cells.length, prefix() + 'members', REDIS_KEYS.ridersGeo, ...cells, ...args) as Hit[] | null;
    if (hits?.length) return hits.sort((a,b) => Number(a[1])-Number(b[1]));
  }
  return await redis.geosearch(REDIS_KEYS.ridersGeo, ...args) as Hit[];
}

export async function pruneSpatial(ids: string[], cutoff: number) {
  return Number(await redis.eval(`
    local count = 0
    for i=2,#ARGV do
      local id = ARGV[i]
      local last = redis.call('ZSCORE',KEYS[1],id)
      if last and tonumber(last) <= tonumber(ARGV[1]) then
        local old = redis.call('HGET',KEYS[3],id)
        if old then
          redis.call('ZREM',old,id)
          redis.call('SREM',string.match(old, '^(.+:)')..'members',id)
        end
        redis.call('HDEL',KEYS[3],id)
        redis.call('ZREM',KEYS[1],id)
        redis.call('ZREM',KEYS[2],id)
        count = count+1
      end
    end
    return count`, 3, REDIS_KEYS.ridersLastSeen, REDIS_KEYS.ridersGeo, membership, cutoff, ...ids));
}
