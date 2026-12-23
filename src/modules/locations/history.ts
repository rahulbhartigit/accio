import { config } from '../../common/config.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from '../../common/db.js';
import { redis } from '../../common/redis.js';
import { REDIS_KEYS } from './keys.js';

const key = REDIS_KEYS.historyQueue;
const sample = z.object({
  rider_id: z.string().uuid(), order_id: z.string().uuid().nullable(),
  lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
  recorded_at: z.string().datetime(),
});

export async function appendSample(posKey: string, now: number, data: z.infer<typeof sample>) {
  await redis.eval(`
    local old = tonumber(redis.call('HGET',KEYS[1],'flushed_at_ms') or 0)
    if old >= tonumber(ARGV[1]) then return end
    redis.call('XADD',KEYS[2],'*','id',ARGV[2],'sample',ARGV[3])
    redis.call('HSET',KEYS[1],'flushed_at_ms',ARGV[1])`,
    2, posKey, key, now, randomUUID(), JSON.stringify(data));
}

export async function flushLocationHistory(maxBatch = 500): Promise<number> {
  // Atomically migrate remaining Phase 7 list entries without dropping samples.
  if (await redis.exists('loc:history:queue')) {
    await redis.eval(`
      for i=1,#ARGV do
        local raw = redis.call('LINDEX',KEYS[1],0)
        if not raw then break end
        redis.call('XADD',KEYS[2],'*','id',ARGV[i],'sample',raw)
        redis.call('LPOP',KEYS[1])
      end`, 2, 'loc:history:queue', key, ...Array.from({length:maxBatch}, () => randomUUID()));
  }
  // One logical consumer. Read without removing, so a failed worker's batch
  // remains visible. Concurrent drains share the same unique sample IDs.
  const batch = await redis.xrange(key, '-', '+', 'COUNT', maxBatch);
  if (!batch.length) return 0;
  const rows = [];
  for (const [streamId, fields] of batch) {
    try {
      const id = z.string().uuid().parse(fields[1]);
      rows.push({ sample_id: id, ...sample.parse(JSON.parse(fields[3]!)) });
    } catch {
      await redis.xadd('loc:history:invalid', 'MAXLEN', '~', 100, '*', 'stream_id', streamId);
    }
  }
  // A single statement commits history and rider snapshots together.
  const inserted = await db.query(`WITH samples AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS s(sample_id uuid,rider_id uuid,order_id uuid,
        lat double precision,lng double precision,recorded_at timestamptz)
    ), saved AS (
      INSERT INTO rider_location_history(sample_id,rider_id,order_id,lat,lng,recorded_at)
      SELECT s.sample_id,s.rider_id,o.id,s.lat,s.lng,s.recorded_at
      FROM samples s JOIN riders r ON r.id=s.rider_id LEFT JOIN orders o ON o.id=s.order_id
      ORDER BY s.sample_id ON CONFLICT (sample_id) DO NOTHING RETURNING *
    ), latest AS (
      SELECT DISTINCT ON (rider_id) * FROM saved ORDER BY rider_id,recorded_at DESC
    ), refreshed AS (
      UPDATE riders r SET last_lat=s.lat,last_lng=s.lng,last_seen_at=s.recorded_at,
        is_online=s.recorded_at >= now() - make_interval(secs=>$2)
      FROM latest s WHERE r.id=s.rider_id AND (r.last_seen_at IS NULL OR r.last_seen_at < s.recorded_at)
    ) SELECT count(*)::int AS n FROM saved`, [JSON.stringify(rows), config.RIDER_OFFLINE_THRESHOLD_SECONDS]);
  // XDEL is the acknowledgment. A crash here safely replays the batch.
  await redis.xdel(key,...batch.map(([id]) => id));
  return inserted.rows[0].n as number;
}
