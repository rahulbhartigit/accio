import { db } from '../../common/db.js';
import { redis } from '../../common/redis.js';
import { config } from '../../common/config.js';

export const gpsKey = () => 'ops:gps:' + config.H3_CITY;

// One SQL snapshot avoids counting a slot twice as an offer becomes an assignment.
export async function invariants() {
  const {rows} = await db.query<{duplicates:number; over_capacity:number; load_drift:number}>(`
    WITH commitments AS (
      SELECT id AS order_id,assigned_rider_id AS rider_id FROM orders
        WHERE status IN ('READY','PICKED_UP') AND assigned_rider_id IS NOT NULL
      UNION ALL SELECT order_id,rider_id FROM offers WHERE status='CREATED'
    ), loads AS (
      SELECT r.capacity,r.active_load,count(c.rider_id) AS actual
      FROM riders r LEFT JOIN commitments c ON c.rider_id=r.id GROUP BY r.id
    ), duplicates AS (
      SELECT order_id FROM commitments GROUP BY order_id HAVING count(*)>1
      UNION SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*)>1
    )
    SELECT (SELECT count(*)::int FROM duplicates) AS duplicates,
      count(*) FILTER (WHERE actual>capacity OR active_load>capacity OR active_load<0)::int AS over_capacity,
      count(*) FILTER (WHERE actual<>active_load)::int AS load_drift FROM loads`);
  return rows[0]!;
}

export function alerts(state:Awaited<ReturnType<typeof invariants>>) {
  return Object.entries(state).filter(([,count]) => count>0).map(([code,count]) => ({code,count}));
}

export async function checkInvariants() {
  const violations = alerts(await invariants());
  if (!violations.length) return;
  console.error('Critical dispatch invariant violation',violations);
  await redis.xadd('ops:incidents:'+config.H3_CITY,'MAXLEN','~',100,'*','alerts',JSON.stringify(violations));
}
