// Inject deterministic failures only into these two local processes.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
assert.equal(process.env.DATABASE_URL,'postgresql://tomato:tomato@127.0.0.1:25435/tomato_test');
assert.equal(process.env.REDIS_URL,'redis://127.0.0.1:26382');
const [, , root, phase] = process.argv;
const load = name => import(pathToFileURL(root + '/dist/src/' + name + '.js').href);
const {db} = await load('common/db');
const {redis} = await load('common/redis');
const {transitionOrderStatus} = await load('modules/orders/service');
const {recordRiderLocation, flushLocationHistory} = await load('modules/locations/service');
const {runSweeperTick} = await load('modules/dispatch/service');
const {replayTrackingEvents} = await load('modules/tracking/publisher');
const count = 100;
try {
  const users = await db.query("INSERT INTO users(name,password_hash,role) VALUES('customer','x','customer'),('cafe','x','restaurant') RETURNING id,role");
  const customer = users.rows.find(u => u.role === 'customer').id;
  const cafe = users.rows.find(u => u.role === 'restaurant').id;
  await db.query("INSERT INTO restaurants(id,name,lat,lng) VALUES($1,'cafe',28,77)", [cafe]);
  const orders = await db.query(`INSERT INTO orders(customer_id,restaurant_id,total,payment_status,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng)
    SELECT $1,$2,100,'SUCCEEDED',28,77,28.01,77 FROM generate_series(1,$3::int) RETURNING id`,[customer,cafe,count]);
  const fail = async () => { throw new Error('injected failure'); };
  const { xadd, eval: run } = redis;
  const log = console.error;
  let failures = 0;
  try {
    console.error = (...args) => { if (args[0] === 'Outbox delivery deferred' || args[0] === 'Failed to publish tracking event') failures++; else log(...args); };
    redis.xadd = redis.eval = fail;
    for (const {id} of orders.rows) await transitionOrderStatus(id,'ACCEPTED',cafe,'restaurant');
  } finally {
    console.error = log;
    redis.xadd = xadd;
    redis.eval = run;
  }
  assert.equal(failures,count);
  const riders = await db.query(`WITH u AS (INSERT INTO users(name,password_hash,role)
    SELECT 'rider','x','rider' FROM generate_series(1,$1::int) RETURNING id)
    INSERT INTO riders(id) SELECT id FROM u RETURNING id`,[count]);
  for (const {id} of riders.rows) await recordRiderLocation(id,{lat:28,lng:77});
  const query = db.query;
  try {
    db.query = fail;
    await assert.rejects(flushLocationHistory(),/injected failure/);
  } finally { db.query = query; }
  if (phase === 'phase8') await db.query('UPDATE order_outbox SET due_at=now()');
  await runSweeperTick();
  await runSweeperTick();
  const events = await Promise.all(orders.rows.map(({id}) => replayTrackingEvents(id,'0-0')));
  const delivered = events.filter(e => e.length === 1 && e[0].data.status === 'ACCEPTED').length;
  const history = await db.query('SELECT count(*)::int AS n,count(DISTINCT rider_id)::int AS riders FROM rider_location_history');
  console.log({ phase, injectedEvents: count, delivered, injectedSamples: count, saved: history.rows[0].n });
  assert.equal(history.rows[0].n, history.rows[0].riders);
  if (phase === 'phase8') {
    assert.equal(delivered,count);
    assert.equal(history.rows[0].n,count);
  }
} finally {
  await redis.quit();
  await db.end();
}
