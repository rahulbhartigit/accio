// Isolated first-pass matching, without background retries or simulated GPS motion.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
assert.equal(process.env.DATABASE_URL,'postgresql://tomato:tomato@127.0.0.1:25435/tomato_test');
assert.equal(process.env.REDIS_URL,'redis://127.0.0.1:26382');
const [, , root, phase] = process.argv;
const load = name => import(pathToFileURL(root+'/dist/src/'+name+'.js').href);
const {db} = await load('common/db');
const {redis} = await load('common/redis');
const {seedRiderLocation} = await load('modules/locations/service');
const {processDispatchBatch,processDispatchJob} = await load('modules/dispatch/service');
const {closeDispatchQueues} = await load('modules/dispatch/queues');
async function actor(role) {
  return (await db.query("INSERT INTO users(name,password_hash,role) VALUES('fixture','x',$1) RETURNING id",[role])).rows[0].id;
}
try {
  const customer = await actor('customer');
  for (let i=0; i<50; i++) {
    const lat = -20+i*0.25;
    const near = await actor('rider');
    const far = await actor('rider');
    await db.query('INSERT INTO riders(id,capacity) VALUES($1,1),($2,1)',[near,far]);
    await seedRiderLocation(near,lat,77);
    await seedRiderLocation(far,lat+0.015,77);
    async function ready(y) {
      const restaurant = await actor('restaurant');
      await db.query("INSERT INTO restaurants(id,name,lat,lng) VALUES($1,'fixture',$2,77)",[restaurant,y]);
      return (await db.query(`INSERT INTO orders(customer_id,restaurant_id,total,payment_status,status,dispatch_state,
        pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,ready_at)
        VALUES($1,$2,100,'SUCCEEDED','READY','SEARCHING',$3,77,$3,77.01,now()) RETURNING id`,
        [customer,restaurant,y])).rows[0].id;
    }
    const flexible = await ready(lat+0.002);
    const constrained = await ready(lat-0.005);
    await db.query(`INSERT INTO offers(order_id,rider_id,status,attempt_round,distance_km,expires_at,responded_at)
      VALUES($1,$2,'DECLINED',1,2.22,now()+interval '30 seconds',now())`,[constrained,far]);
    const orders = i%2 ? [flexible,constrained] : [constrained,flexible];
    if (phase==='phase8') {
      for (const id of orders) await processDispatchJob(id);
    } else await processDispatchBatch(orders);
  }
  const result = (await db.query(`SELECT count(*)::int AS offered, count(DISTINCT order_id)::int AS orders,
    count(DISTINCT rider_id)::int AS riders, round(avg(distance_km)::numeric,3) AS mean_km
    FROM offers WHERE status='CREATED'`)).rows[0];
  console.log({phase,...result});
  assert.equal(result.offered,result.orders);
  assert.equal(result.offered,result.riders);
  if (phase==='phase9') assert.equal(result.offered,100);
} finally {
  await closeDispatchQueues();
  await redis.quit();
  await db.end();
}
