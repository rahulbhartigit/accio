import { config } from '../../common/config.js';
import { db } from '../../common/db.js';
import { redis } from '../../common/redis.js';
import type { LatLng, OrderStatus } from '../../common/types.js';
import { publishTrackingEvent } from '../tracking/publisher.js';
import { computeEta, type EtaPhase } from './eta.js';

export const REDIS_KEYS = {
  onlineSince: (id: string) => `rider:online_since:${id}`,
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  historyQueue: 'loc:history:queue',
  riderPos: (riderId: string) => `rider:pos:${riderId}`,
  riderActiveOrders: (riderId: string) => `rider:active_orders:${riderId}`,
  orderEtaState: (orderId: string) => `order:eta_state:${orderId}`,
} as const;

const RIDER_POS_TTL_SECONDS = 300;
const ACTIVE_ORDERS_CACHE_TTL_SECONDS = 60;
const IDLE_MARKER = 'idle';
const IDLE_CACHE_TTL_SECONDS = 15;
const STALE_PRUNE_MS = 60 * 60 * 1_000;
const HISTORY_RETENTION_HOURS = 48;
const ETA_PERSIST_DELTA_MIN = 0.3;
const ETA_PERSIST_INTERVAL_MS = 15_000;

export interface RiderLocationInput {
  lat: number;
  lng: number;
  heading?: number | undefined;
  speed_kmh?: number | undefined;
  timestampMs?: number | undefined;
}

export interface RiderPosition {
  lat: number;
  lng: number;
  heading: number | null;
  speedKmh: number | null;
  tsMs: number;
  online: boolean;
  lastSeenSecondsAgo: number;
}

export interface CandidateRider {
  riderId: string;
  distanceKm: number;
  lastSeenMs: number;
  lat: number;
  lng: number;
}

interface HistorySample {
  rider_id: string;
  order_id: string | null;
  lat: number;
  lng: number;
  recorded_at: string;
}

interface ActiveOrderRow {
  id: string;
  status: OrderStatus;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_minutes: number | null;
  assigned_rider_id: string;
}

export async function seedRiderLocation(
  riderId: string,
  lat: number,
  lng: number,
  nowMs = Date.now(),
): Promise<void> {
  await redis
    .pipeline()
    .set(REDIS_KEYS.onlineSince(riderId), String(nowMs), 'EX', config.RIDER_OFFLINE_THRESHOLD_SECONDS, 'NX')
    .expire(REDIS_KEYS.onlineSince(riderId), config.RIDER_OFFLINE_THRESHOLD_SECONDS)
    .geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId)
    .zadd(REDIS_KEYS.ridersLastSeen, String(nowMs), riderId)
    .hset(REDIS_KEYS.riderPos(riderId), {
      lat: String(lat),
      lng: String(lng),
      ts_ms: String(nowMs),
      flushed_at_ms: String(nowMs),
    })
    .expire(REDIS_KEYS.riderPos(riderId), RIDER_POS_TTL_SECONDS)
    .exec();
}

export async function setRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  await redis
    .multi()
    .srem(key, IDLE_MARKER)
    .sadd(key, orderId)
    .expire(key, ACTIVE_ORDERS_CACHE_TTL_SECONDS)
    .exec();
}

async function loadActiveOrders(riderId: string): Promise<ActiveOrderRow[]> {
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  const cached = await redis.smembers(key);
  // Missing keys require a lookup. Only an explicit idle result can skip it.
  if (cached.length === 1 && cached[0] === IDLE_MARKER) return [];

  // Use the assigned-rider index so a partially rebuilt set cannot hide a
  // second assignment. Active pings need the current phase and ETA anyway.
  const { rows } = await db.query<ActiveOrderRow>(
    `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, eta_minutes, assigned_rider_id
     FROM orders WHERE assigned_rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
    [riderId],
  );
  const ids = rows.map((row) => row.id);
  const stale = cached.filter((id) => !ids.includes(id));
  if (!ids.length || stale.length || ids.length !== cached.length) {
    // Only remove observed entries. A concurrent assignment may have added
    // another ID since the read, and always takes precedence over 'idle'.
    const refresh = redis.multi();
    if (stale.length) refresh.srem(key, ...stale);
    if (ids.length) {
      refresh.sadd(key, ...ids).expire(key, ACTIVE_ORDERS_CACHE_TTL_SECONDS);
    } else {
      refresh.sadd(key, IDLE_MARKER).expire(key, IDLE_CACHE_TTL_SECONDS);
    }
    await refresh.exec();
  }
  return rows;
}

export async function removeRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  await redis.srem(key, orderId);
}

export async function getRiderPosition(riderId: string, nowMs = Date.now()): Promise<RiderPosition | null> {
  const [pos, lastSeenRaw] = await Promise.all([
    redis.hgetall(REDIS_KEYS.riderPos(riderId)),
    redis.zscore(REDIS_KEYS.ridersLastSeen, riderId),
  ]);
  const lat = Number(pos.lat);
  const lng = Number(pos.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const tsMs = lastSeenRaw ? Number(lastSeenRaw) : Number(pos.ts_ms ?? 0);
  const ageMs = Math.max(0, nowMs - tsMs);
  const thresholdMs = config.RIDER_OFFLINE_THRESHOLD_SECONDS * 1_000;
  const headingVal = pos.heading !== undefined ? Number(pos.heading) : NaN;
  const speedVal = pos.speed_kmh !== undefined ? Number(pos.speed_kmh) : NaN;

  return {
    lat,
    lng,
    heading: Number.isFinite(headingVal) ? headingVal : null,
    speedKmh: Number.isFinite(speedVal) ? speedVal : null,
    tsMs,
    online: lastSeenRaw !== null && ageMs <= thresholdMs,
    lastSeenSecondsAgo: Math.round(ageMs / 100) / 10,
  };
}

export async function isRiderOnline(riderId: string, nowMs = Date.now()): Promise<boolean> {
  const lastSeenRaw = await redis.zscore(REDIS_KEYS.ridersLastSeen, riderId);
  if (lastSeenRaw === null) return false;
  return nowMs - Number(lastSeenRaw) <= config.RIDER_OFFLINE_THRESHOLD_SECONDS * 1_000;
}

export async function getActiveRiderPosition(order: {
  id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
}): Promise<RiderPosition | null> {
  if (!order.assigned_rider_id || (order.status !== 'READY' && order.status !== 'PICKED_UP')) return null;
  const position = await getRiderPosition(order.assigned_rider_id);
  if (!position) return null;
  // A delivery or cancellation may have committed while fetching the position.
  const active = await db.query(
    `SELECT 1 FROM orders WHERE id = $1 AND assigned_rider_id = $2 AND status IN ('READY', 'PICKED_UP')`,
    [order.id, order.assigned_rider_id],
  );
  return active.rowCount === 1 ? position : null;
}

export async function findNearestOnlineRiders(
  pickupLat: number,
  pickupLng: number,
  radiusKm: number,
  limit: number | null = 30,
  nowMs = Date.now(),
): Promise<CandidateRider[]> {
  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    pickupLng,
    pickupLat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;

  if (!raw || raw.length === 0) return [];

  const riderIds = raw.map(([id]) => id);
  const lastSeenValues = await redis.zmscore(REDIS_KEYS.ridersLastSeen, ...riderIds);
  const cutoffMs = nowMs - config.RIDER_OFFLINE_THRESHOLD_SECONDS * 1_000;

  const candidates: CandidateRider[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const lastSeenRaw = lastSeenValues[i];
    if (!entry || lastSeenRaw === null || lastSeenRaw === undefined) continue;
    const lastSeenMs = Number(lastSeenRaw);
    if (!Number.isFinite(lastSeenMs) || lastSeenMs < cutoffMs) continue;
    candidates.push({
      riderId: entry[0],
      distanceKm: Number(entry[1]),
      lng: Number(entry[2][0]), lat: Number(entry[2][1]),
      lastSeenMs,
    });
    if (limit !== null && candidates.length >= limit) break;
  }
  return candidates;
}

export async function recordRiderLocation(
  riderId: string,
  input: RiderLocationInput,
): Promise<{ rider_id: string; status: 'OK'; online: true; active_orders_updated: number }> {
  const nowMs = Date.now();
  const tsMs = input.timestampMs && Number.isFinite(input.timestampMs)
    ? Math.min(input.timestampMs, nowMs + 5_000)
    : nowMs;

  const posKey = REDIS_KEYS.riderPos(riderId);
  const prevFlushedRaw = await redis.hget(posKey, 'flushed_at_ms');
  const prevFlushedMs = prevFlushedRaw ? Number(prevFlushedRaw) : 0;

  const hashFields: Record<string, string> = {
    lat: String(input.lat),
    lng: String(input.lng),
    ts_ms: String(nowMs),
  };
  if (input.heading !== undefined) hashFields.heading = String(input.heading);
  if (input.speed_kmh !== undefined) hashFields.speed_kmh = String(input.speed_kmh);

  // Hot path: single Redis pipeline, zero synchronous Postgres writes for idle riders
  await redis
    .pipeline()
    .set(REDIS_KEYS.onlineSince(riderId), String(nowMs), 'EX', config.RIDER_OFFLINE_THRESHOLD_SECONDS, 'NX')
    .expire(REDIS_KEYS.onlineSince(riderId), config.RIDER_OFFLINE_THRESHOLD_SECONDS)
    .geoadd(REDIS_KEYS.ridersGeo, input.lng, input.lat, riderId)
    .zadd(REDIS_KEYS.ridersLastSeen, String(nowMs), riderId)
    .hset(posKey, hashFields)
    .expire(posKey, RIDER_POS_TTL_SECONDS)
    .exec();

  const activeOrders = await loadActiveOrders(riderId);

  let updatedCount = 0;
  const riderCoords: LatLng = { lat: input.lat, lng: input.lng };
  const tsIso = new Date(tsMs).toISOString();

  for (const order of activeOrders) {
    const stateKey = REDIS_KEYS.orderEtaState(order.id);
    const prevState = await redis.hgetall(stateKey);
    const prevEta = prevState.eta !== undefined ? Number(prevState.eta) : order.eta_minutes;
    const prevPhase = prevState.phase ? (prevState.phase as EtaPhase) : null;
    const prevDistKm = prevState.dist_km !== undefined ? Number(prevState.dist_km) : null;
    const persistedEta = prevState.persisted_eta !== undefined ? Number(prevState.persisted_eta) : null;
    const persistedAtMs = prevState.persisted_at_ms !== undefined ? Number(prevState.persisted_at_ms) : 0;

    const etaResult = computeEta({
      status: order.status,
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      riderLocation: riderCoords,
      assignedRiderId: riderId,
      previousEtaMinutes: prevEta,
      previousPhase: prevPhase,
      previousDistanceKm: prevDistKm,
      nowMs,
    });

    const newEta = etaResult.etaMinutes;
    const shouldPersist =
      newEta !== null
      && (
        persistedEta === null
        || !Number.isFinite(persistedEta)
        || Math.abs(newEta - persistedEta) >= ETA_PERSIST_DELTA_MIN
        || nowMs - persistedAtMs >= ETA_PERSIST_INTERVAL_MS
      );

    await redis
      .pipeline()
      .hset(stateKey, {
        eta: newEta !== null ? String(newEta) : '',
        phase: etaResult.phase,
        dist_km: etaResult.distanceKm !== null ? String(etaResult.distanceKm) : '',
        persisted_eta: shouldPersist && newEta !== null ? String(newEta) : String(persistedEta ?? newEta ?? ''),
        persisted_at_ms: shouldPersist ? String(nowMs) : String(persistedAtMs),
      })
      .expire(stateKey, 7_200)
      .exec();

    if (shouldPersist && newEta !== null) {
      db.query(
        `UPDATE orders SET eta_minutes = $2, updated_at = NOW()
         WHERE id = $1 AND assigned_rider_id = $3 AND status = $4`,
        [order.id, newEta, riderId, order.status],
      ).catch(
        (error) => console.error('Failed to persist sampled ETA', { orderId: order.id, error }),
      );
    }

    await publishTrackingEvent(order.id, 'location', {
      order_id: order.id,
      rider_id: riderId,
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      speed_kmh: input.speed_kmh ?? null,
      eta_minutes: newEta,
      status: order.status,
      phase: etaResult.phase,
      ts: tsIso,
    });
    updatedCount += 1;
  }

  // Sampled history persistence queue
  if (nowMs - prevFlushedMs >= config.LOCATION_HISTORY_SAMPLE_SECONDS * 1_000) {
    const sample: HistorySample = {
      rider_id: riderId,
      order_id: activeOrders[0]?.id ?? null,
      lat: input.lat,
      lng: input.lng,
      recorded_at: new Date(nowMs).toISOString(),
    };
    await redis
      .pipeline()
      .hset(posKey, 'flushed_at_ms', String(nowMs))
      .rpush(REDIS_KEYS.historyQueue, JSON.stringify(sample))
      .exec();
  }

  return {
    rider_id: riderId,
    status: 'OK',
    online: true,
    active_orders_updated: updatedCount,
  };
}

export async function flushLocationHistory(maxBatch = 500): Promise<number> {
  const items: HistorySample[] = [];
  for (let i = 0; i < maxBatch; i += 1) {
    const raw = await redis.lpop(REDIS_KEYS.historyQueue);
    if (!raw) break;
    try {
      items.push(JSON.parse(raw) as HistorySample);
    } catch {
      // Skip malformed entry
    }
  }
  if (items.length === 0) return 0;

  const values: unknown[] = [];
  const placeholders: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const base = i * 5;
    placeholders.push(`($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::double precision, $${base + 4}::double precision, $${base + 5}::timestamptz)`);
    values.push(item.rider_id, item.order_id, item.lat, item.lng, item.recorded_at);
  }

  await db.query(
    `INSERT INTO rider_location_history (rider_id, order_id, lat, lng, recorded_at) VALUES ${placeholders.join(', ')}`,
    values,
  );

  // Deduplicate latest sample per rider for riders table snapshot update
  const latestByRider = new Map<string, HistorySample>();
  for (const item of items) {
    latestByRider.set(item.rider_id, item);
  }
  for (const sample of latestByRider.values()) {
    await db.query(
      `UPDATE riders
       SET last_lat = $2, last_lng = $3, last_seen_at = $4::timestamptz, is_online = TRUE
       WHERE id = $1`,
      [sample.rider_id, sample.lat, sample.lng, sample.recorded_at],
    );
  }

  return items.length;
}

export async function cleanupOfflineRiders(nowMs = Date.now()): Promise<{ markedOffline: number; pruned: number }> {
  const offlineCutoffMs = nowMs - config.RIDER_OFFLINE_THRESHOLD_SECONDS * 1_000;
  const staleIds = await redis.zrangebyscore(REDIS_KEYS.ridersLastSeen, '-inf', offlineCutoffMs, 'LIMIT', 0, 500);
  let markedOffline = 0;
  if (staleIds.length > 0) {
    const result = await db.query(
      `UPDATE riders SET is_online = FALSE WHERE id = ANY($1::uuid[]) AND is_online = TRUE`,
      [staleIds],
    );
    markedOffline = result.rowCount ?? 0;
  }

  const pruneCutoffMs = nowMs - STALE_PRUNE_MS;
  const veryStaleIds = await redis.zrangebyscore(REDIS_KEYS.ridersLastSeen, '-inf', pruneCutoffMs, 'LIMIT', 0, 500);
  let pruned = 0;
  if (veryStaleIds.length > 0) {
    await redis
      .pipeline()
      .zrem(REDIS_KEYS.ridersLastSeen, ...veryStaleIds)
      .zrem(REDIS_KEYS.ridersGeo, ...veryStaleIds)
      .exec();
    pruned = veryStaleIds.length;
  }

  return { markedOffline, pruned };
}

export async function pruneOldLocationHistory(): Promise<number> {
  const result = await db.query(
    `DELETE FROM rider_location_history WHERE recorded_at < NOW() - ($1 || ' hours')::interval`,
    [HISTORY_RETENTION_HOURS],
  );
  return result.rowCount ?? 0;
}

export async function countOnlineRiders(nowMs = Date.now()): Promise<number> {
  const cutoffMs = nowMs - config.RIDER_OFFLINE_THRESHOLD_SECONDS * 1_000;
  return redis.zcount(REDIS_KEYS.ridersLastSeen, cutoffMs, '+inf');
}
