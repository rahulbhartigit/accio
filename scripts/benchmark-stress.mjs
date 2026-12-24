import {randomUUID} from 'node:crypto';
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
const {closeDispatchQueues} = await load('modules/dispatch/queues');
async function actor(role) {
  return (await db.query("INSERT INTO users(name,password_hash,role) VALUES('fixture','x',$1) RETURNING id",[role])).rows[0].id;
}
const {processDispatchBatch}=await load('modules/dispatch/service');
const {createWindow}=await load('modules/dispatch/window');
const {invariants}=await load('modules/operations/health');

// Independent neighborhoods with 20 riders each. No acceptances or releases:
// this measures how pending reservations and retry scheduling behave under overload.
async function scenario(orders,riders,lat) {
  const customer=await actor('customer');
  const restaurant=await actor('restaurant');
  await db.query("INSERT INTO restaurants(id,name,lat,lng) VALUES($1,'fixture',$2,0)",[restaurant,lat]);
  const fleet=Array.from({length:riders},()=>randomUUID());
  await db.query("INSERT INTO users(id,name,password_hash,role) SELECT id,'fixture','x','rider' FROM unnest($1::uuid[]) id",[fleet]);
  await db.query('INSERT INTO riders(id,capacity) SELECT id,2 FROM unnest($1::uuid[]) id',[fleet]);
  const groups=riders/20;
  for(let i=0;i<riders;i+=100) {
    await Promise.all(fleet.slice(i,i+100).map((id,j)=>
      seedRiderLocation(id,lat+j%20*0.0001,Math.floor((i+j)/20)*0.5)));
  }
  const ids=Array.from({length:orders},()=>randomUUID());
  await db.query(`INSERT INTO orders(id,customer_id,restaurant_id,total,payment_status,status,dispatch_state,
    pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,ready_at)
    SELECT id,$2,$3,100,'SUCCEEDED','READY','SEARCHING',$4::float,
      ((n-1)%$5)*0.5,$4::float+0.001,((n-1)%$5)*0.5,now()
    FROM unnest($1::uuid[]) WITH ORDINALITY AS input(id,n)`,[ids,customer,restaurant,lat,groups]);
  const worker=createWindow(processDispatchBatch,8);
  const start=Date.now();
  let saturatedAt;
  for(let i=0;i<orders;i+=8) {
    if (i===riders*2) saturatedAt=Date.now();
    await Promise.all(ids.slice(i,i+8).map(id=>worker.submit(id)));
  }
  const ms=Date.now()-start;
  const shortageMs=saturatedAt === undefined ? undefined : ms-(saturatedAt-start);
  const counts=(await db.query(`SELECT count(f.id)::int AS offered,
    count(*) FILTER (WHERE f.id IS NULL AND o.next_dispatch_at IS NOT NULL)::int AS queued,
    count(*) FILTER (WHERE o.shortage_minutes>0)::int AS shortage
    FROM orders o LEFT JOIN offers f ON f.order_id=o.id AND f.status='CREATED'
    WHERE o.customer_id=$1`,[customer])).rows[0];
  const state=await invariants();
  console.log(JSON.stringify({phase,orders,riders,...counts,...state,ms,shortageMs,ordersPerSecond:Math.round(orders*1000/ms)}));
  assert.deepEqual(state,{duplicates:0,over_capacity:0,load_drift:0});
  assert.equal(counts.offered+counts.queued,orders);
  assert.equal(counts.offered,Math.min(orders,riders*2));
  assert.equal(counts.shortage,counts.queued);
}
try {
  for (const [orders,riders,lat] of [[300,200,5],[500,100,6],[1000,100,7],[2000,500,8],[10000,2000,9]]) {
    if (process.env.SHORTAGE_BENCH && orders>1000) break;
    await scenario(orders,riders,lat);
  }
} finally {
  await closeDispatchQueues();
  await redis.quit();
  await db.end();
}
