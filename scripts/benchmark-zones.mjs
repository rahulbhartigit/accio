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
const {closeDispatchQueues,enqueueDispatchOrder} = await load('modules/dispatch/queues');
async function actor(role) {
  return (await db.query("INSERT INTO users(name,password_hash,role) VALUES('fixture','x',$1) RETURNING id",[role])).rows[0].id;
}
import {setTimeout as sleep} from 'node:timers/promises';
const {config}=await load('common/config');
const {startDispatchWorkers}=await load('modules/dispatch/worker-runtime');
const workers=[];
function start(zone) {
  config.DISPATCH_WORKER_ZONE=zone;
  const worker=startDispatchWorkers({enableSweeper:false,concurrency:4});
  workers.push(worker);
  return worker;
}
const boundary=[28.612340674159416,77.21062760801424];
const supply=[28.613994886906585,77.20776808826099];
const stats=async () => (await db.query(`
  SELECT count(*)::int AS offers,count(DISTINCT order_id)::int AS orders,
    count(DISTINCT rider_id)::int AS riders,
    count(*) FILTER (WHERE pickup_lat<28.613)::int AS cross_boundary
  FROM offers JOIN orders ON orders.id=offers.order_id WHERE offers.status='CREATED'`)).rows[0];
try {
  const customer=await actor('customer');
  const ids=[];
  for (const [point,count] of [[boundary,20],[supply,5]]) {
    const rest=await actor('restaurant');
    await db.query("INSERT INTO restaurants(id,name,lat,lng) VALUES($1,'fixture',$2,$3)",[rest,...point]);
    for(let i=0;i<count;i++) {
      const rider=await actor('rider');
      await db.query('INSERT INTO riders(id,capacity) VALUES($1,1)',[rider]);
      await seedRiderLocation(rider,...supply);
      ids.push((await db.query(`INSERT INTO orders(customer_id,restaurant_id,total,payment_status,status,dispatch_state,
        pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,ready_at)
        VALUES($1,$2,100,'SUCCEEDED','READY','SEARCHING',$3,$4,$3,77.22,now()) RETURNING id`,
        [customer,rest,...point])).rows[0].id);
    }
  }
  start(1);
  start(0);
  await sleep(150);
  await workers.pop().close();
  const begin=Date.now();
  await Promise.all(ids.map(id=>enqueueDispatchOrder(id,'READY')));
  await sleep(1500);
  const during=await stats();
  const restored=Date.now();
  start(0);
  let final=await stats();
  while(final.orders<25 && Date.now()-restored<10000) {
    await sleep(20);
    final=await stats();
  }
  console.log({phase,during,final,recovery_ms:Date.now()-restored,elapsed_ms:Date.now()-begin});
  assert.deepEqual(final,{offers:25,orders:25,riders:25,cross_boundary:20});
  if(phase==='phase10') assert.deepEqual(during,{offers:5,orders:5,riders:5,cross_boundary:0});
} finally {
  await Promise.all(workers.map(w=>w.close()));
  await closeDispatchQueues();
  await redis.quit();
  await db.end();
}
