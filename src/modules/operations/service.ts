import { latLngToCell, cellToBoundary } from 'h3-js';
import { z } from 'zod';
import { config } from '../../common/config.js';
import { db } from '../../common/db.js';
import { redis } from '../../common/redis.js';
import { REDIS_KEYS } from '../locations/keys.js';
import { getDispatchQueue } from '../dispatch/queues.js';
import { allZones } from '../dispatch/partitions.js';
import { alerts, gpsKey, invariants } from './health.js';

const numeric = z.number();
const cellSchema = z.object({
  cell: z.string(), boundary: z.array(z.tuple([numeric,numeric])),
  available: numeric, waiting: numeric,
});
export const snapshotSchema = z.object({
  city: z.string(), generated: z.string(),
  assignment_seconds: z.array(z.object({ le: numeric.nullable(), count: numeric })),
  waiting: numeric, oldest_seconds: numeric, offers_per_order: numeric.nullable(),
  acceptance: numeric.nullable(), utilization: numeric.nullable(), fairness: numeric.nullable(),
  online: numeric, gps: z.object({ accepted: numeric, rejected: numeric }),
  queues: z.array(z.object({ zone: numeric, waiting: numeric, delayed: numeric, lag_seconds: numeric })),
  outbox: z.object({ pending: numeric, lag_seconds: numeric }), history_entries: numeric,
  invariants: z.object({ duplicates: numeric, over_capacity: numeric, load_drift: numeric }),
  alerts: z.array(z.object({ code: z.string(), count: numeric })),
  cells: z.array(cellSchema),
});

async function fleet() {
  const ids = await redis.zrangebyscore(REDIS_KEYS.ridersLastSeen,
    Date.now()-config.RIDER_OFFLINE_THRESHOLD_SECONDS*1000,'+inf');
  const cells = new Map<string,z.infer<typeof cellSchema>>();
  function area(lat:number,lng:number) {
    const cell = latLngToCell(lat,lng,8);
    if (!cells.has(cell)) cells.set(cell,{cell,boundary:cellToBoundary(cell),available:0,waiting:0});
    return cells.get(cell)!;
  }
  const {rows} = await db.query(`
    SELECT r.id,r.capacity,r.active_load,count(o.id)::int AS jobs
    FROM riders r LEFT JOIN offers o ON o.rider_id=r.id AND o.status IN ('ACCEPTED','REASSIGNED')
      AND o.created_at >= now()-interval '24 hours'
    WHERE r.id=ANY($1::uuid[]) GROUP BY r.id`,[ids]);
  let used=0, capacity=0, jobs=0, squares=0;
  for (let i=0;i<rows.length;i+=500) {
    const group = rows.slice(i,i+500);
    const positions = await redis.geopos(REDIS_KEYS.ridersGeo,...group.map(r => r.id));
    group.forEach((r,index) => {
      used += r.active_load;
      capacity += r.capacity;
      jobs += r.jobs;
      squares += r.jobs**2;
      const pos = positions[index];
      if (pos) area(Number(pos[1]),Number(pos[0])).available += Math.max(0,r.capacity-r.active_load);
    });
  }
  const waiting = await db.query(`
    SELECT pickup_lat,pickup_lng,extract(epoch FROM now()-ready_at)::float AS age
    FROM orders WHERE status='READY' AND assigned_rider_id IS NULL`);
  let oldest = 0;
  for (const order of waiting.rows) {
    area(order.pickup_lat,order.pickup_lng).waiting++;
    oldest = Math.max(oldest,order.age);
  }
  return {
    online:rows.length, utilization:capacity ? used/capacity : null,
    fairness:squares ? jobs**2/(rows.length*squares) : null,
    cells:[...cells.values()], waiting:waiting.rows.length, oldest_seconds:oldest,
  };
}

async function queueStats(zone:number) {
  const queue = getDispatchQueue(zone);
  const [waiting,delayed,[first]] = await Promise.all([
    queue.getWaitingCount(),queue.getDelayedCount(),queue.getWaiting(0,0),
  ]);
  return {zone,waiting,delayed,lag_seconds:first ?
    Math.max(0,(Date.now()-first.timestamp-(first.opts.delay ?? 0))/1000) : 0};
}

export async function snapshot():Promise<z.infer<typeof snapshotSchema>> {
  const [supply, state, queues, gps, history_entries, latency, offers, outbox] = await Promise.all([
    fleet(), invariants(), Promise.all(allZones().map(queueStats)), redis.hgetall(gpsKey()),
    redis.xlen(REDIS_KEYS.historyQueue),
    db.query<{le:number|null;count:number}>(`
      WITH recent AS (SELECT extract(epoch FROM assigned_at-ready_at) AS seconds FROM orders
        WHERE ready_at>=now()-interval '24 hours' AND assigned_at IS NOT NULL)
      SELECT le,count(seconds)::int AS count FROM unnest(ARRAY[1,2,5,10,30,60,120,NULL]) AS le
      LEFT JOIN recent ON le IS NULL OR seconds<=le GROUP BY le ORDER BY le NULLS LAST`),
    db.query(`SELECT count(o.id)::float/nullif(count(DISTINCT r.id),0) AS offers_per_order,
        count(*) FILTER (WHERE o.status IN ('ACCEPTED','REASSIGNED'))::float /
        nullif(count(*) FILTER (WHERE o.status IN ('ACCEPTED','REASSIGNED','EXPIRED','DECLINED')),0) AS acceptance
      FROM orders r LEFT JOIN offers o ON o.order_id=r.id WHERE r.ready_at>=now()-interval '24 hours'`),
    db.query(`SELECT count(*)::int AS pending,
      greatest(0,extract(epoch FROM now()-min((payload->>'ts')::timestamptz)))::float AS lag_seconds
      FROM order_outbox WHERE published_at IS NULL`),
  ]);
  return {city:config.H3_CITY,generated:new Date().toISOString(),...supply,queues,
    invariants:state,alerts:alerts(state),assignment_seconds:latency.rows,...offers.rows[0],
    outbox:outbox.rows[0],history_entries,gps:{accepted:Number(gps.accepted??0),rejected:Number(gps.rejected??0)}};
}

// Only return explanatory fields, even if a future decision stores sensitive context.
const selected = z.object({
  eta:numeric, source:z.string(), score:numeric, detour:numeric, factors:z.record(z.string(),numeric),
}).partial();
const decision = z.object({
  version:numeric, strategy:z.string(), matching:z.string(), batchSize:numeric,
  city:z.string(), zone:numeric, radiusKm:numeric, candidateCount:numeric,
  distanceKm:numeric, reservedLoadBefore:numeric, capacity:numeric, selected,
}).partial();
export const decisionsSchema = z.array(z.object({
  id:z.string(), status:z.string(), attempt_round:numeric, created_at:z.string(),
  decision:decision.nullable(),
}));

export async function decisions(id:string) {
  const {rows} = await db.query(`SELECT id,status,attempt_round,created_at,allocation_decision
    FROM offers WHERE order_id=$1 ORDER BY created_at,id`,[id]);
  return rows.map(({id,status,attempt_round,created_at,allocation_decision}) => ({
    id,status,attempt_round,created_at:created_at.toISOString(),
    decision:decision.safeParse(allocation_decision).data ?? null,
  }));
}
