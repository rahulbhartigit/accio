#!/bin/sh
set -eu

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-whsec_aiopen_r2_test}"
CHECK_FLOW="${CHECK_FLOW:-false}"

printf 'Checking %s/health\n' "$BASE_URL"
curl --fail --silent --show-error "$BASE_URL/health"
printf '\nChecking %s/ready\n' "$BASE_URL"
curl --fail --silent --show-error "$BASE_URL/ready"
printf '\nChecking %s/docs\n' "$BASE_URL"
curl --fail --silent --show-error --output /dev/null "$BASE_URL/docs"
printf 'Swagger UI: HTTP 200\n'
printf 'Checking %s/docs/json\n' "$BASE_URL"
curl --fail --silent --show-error "$BASE_URL/docs/json" | grep -q '"openapi"'
printf 'OpenAPI JSON: HTTP 200\n'

if [ "$CHECK_FLOW" = "true" ]; then
  node --input-type=module - "$BASE_URL" "$WEBHOOK_SECRET" <<'EOF'
import { createHmac, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const [baseUrl, secret] = process.argv.slice(2);
const cleanUrl = baseUrl.replace(/\/$/, '');

const expiry = process.env.CHECK_EXPIRY === 'true';
// Keep consecutive smoke runs away from each other's live riders.
const center = { lat: 20 + Math.random()*10, lng: 70 + Math.random()*10 };
const evalRes = await fetch(`${cleanUrl}/api/eval/actors`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ riders: expiry ? 2 : 1, restaurants: 1, customers: 1, near: center, rider_capacity: 2 }),
});
if (evalRes.status !== 201) throw new Error(`eval/actors failed: ${evalRes.status}`);
const actors = await evalRes.json();
assert.deepEqual(Object.keys(actors).sort(), ['customers','restaurants','riders']);
for (const role of ['customers','restaurants','riders']) {
  assert.equal(actors[role].length, expiry && role === 'riders' ? 2 : 1);
  assert.deepEqual(Object.keys(actors[role][0]).sort(), role === 'riders' ? ['capacity','id','token'] : ['id','token']);
}
let rider = actors.riders[0];
const rest = actors.restaurants[0];
const cust = actors.customers[0];

const idemKey = `smoke-${randomUUID()}`;
const orderBody = JSON.stringify({ restaurant_id: rest.id, total: 25000 });
const o1 = await fetch(`${cleanUrl}/api/orders`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}`, 'idempotency-key': idemKey },
  body: orderBody,
});
const o2 = await fetch(`${cleanUrl}/api/orders`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}`, 'idempotency-key': idemKey },
  body: orderBody,
});
if (o1.status !== 201 || o2.status !== 201) throw new Error('order create failed');
const order = await o1.json();
const orderDup = await o2.json();
assert.equal(order.status, 'PLACED');
assert.equal(order.total, 25000);
assert.ok(order.id);
if (order.id !== orderDup.id) throw new Error('idempotency mismatch');
console.log('Idempotent order OK:', order.id, order.status, order.total);

const prePay = await fetch(`${cleanUrl}/api/orders/${order.id}/status`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
  body: JSON.stringify({ status: 'ACCEPTED' }),
});
if (prePay.status !== 409) throw new Error(`expected 409 pre-payment, got ${prePay.status}`);
console.log('Pre-payment guard OK: 409');

const rawWebhook = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 25000 } });
const ts = Math.floor(Date.now() / 1000);
const badPay = await fetch(`${cleanUrl}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${'0'.repeat(64)}` },
  body: rawWebhook,
});
if (badPay.status !== 401) throw new Error(`expected 401 forged webhook, got ${badPay.status}`);

const sig = createHmac('sha256', secret).update(`${ts}.${rawWebhook}`).digest('hex');
const goodPay = await fetch(`${cleanUrl}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${sig}` },
  body: rawWebhook,
});
if (goodPay.status !== 200) throw new Error(`webhook failed: ${goodPay.status}`);
assert.equal((await goodPay.json()).status, 'applied');
const replay = await fetch(cleanUrl+'/api/payments/webhook', {
  method: 'POST', headers: {'content-type':'application/json','x-signature':'t='+ts+',v1='+sig}, body: rawWebhook,
});
assert.equal(replay.status,200);
assert.equal((await replay.json()).status,'duplicate');
console.log('Payment webhook HMAC and replay OK');

async function transition(actor,status) {
  const res = await fetch(cleanUrl+'/api/orders/'+order.id+'/status', {
    method:'POST', headers:{'content-type':'application/json',authorization:'Bearer '+actor.token},
    body:JSON.stringify({status}),
  });
  assert.equal(res.status,200,status);
  assert.equal((await res.json()).status,status);
}
async function ping(actor,position) {
  const res = await fetch(cleanUrl+'/api/riders/'+actor.id+'/location', {
    method:'POST', headers:{'content-type':'application/json',authorization:'Bearer '+actor.token},
    body:JSON.stringify(position),
  });
  assert.equal(res.status,200,'GPS');
}
async function waitForOffer(actor) {
  for (let i=0;i<16;i++) {
    const res = await fetch(cleanUrl+'/api/riders/'+actor.id+'/offers', {
      headers:{authorization:'Bearer '+actor.token},
    });
    assert.equal(res.status,200);
    const data=await res.json();
    assert.deepEqual(Object.keys(data),['offers']);
    const offer=data.offers.find(o=>o.order_id===order.id);
    if(offer){
      assert.deepEqual(Object.keys(offer).sort(),['offer_id','order_id']);
      return offer;
    }
    await new Promise(r=>setTimeout(r,500));
  }
  throw new Error('No offer arrived for expected rider');
}
await transition(rest,'ACCEPTED');
if (expiry) {
  await ping(rider,order.pickup);
  await ping(actors.riders[1],{...order.pickup,lat:order.pickup.lat+0.001});
}
await transition(rest,'READY');
let offer = await waitForOffer(rider);
if (expiry) {
  await new Promise(r=>setTimeout(r,31000));
  const late = await fetch(cleanUrl+'/api/riders/'+rider.id+'/offers/'+offer.offer_id+'/accept',{
    method:'POST', headers:{authorization:'Bearer '+rider.token},
  });
  assert.equal(late.status,409);
  assert.equal((await late.json()).error.code,'OFFER_EXPIRED');
  rider=actors.riders[1];
  offer=await waitForOffer(rider);
  console.log('Nearest first, 30s expiry, late rejection and second rider offer OK');
}
const acc = await fetch(`${cleanUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
  method: 'POST',
  headers: { authorization: `Bearer ${rider.token}` },
});
if (acc.status !== 200) throw new Error(`offer accept failed: ${acc.status}`);

await transition(rider,'PICKED_UP');
await ping(rider,expiry ? {...order.pickup,lat:order.pickup.lat+0.001} : order.pickup);
await transition(rider,'DELIVERED');
const final = await fetch(cleanUrl+'/api/orders/'+order.id, {headers:{authorization:'Bearer '+cust.token}});
assert.equal(final.status,200);
const saved = await final.json();
assert.equal(saved.id,order.id);
assert.equal(saved.status,'DELIVERED');
assert.equal(saved.total,order.total);
assert.equal(saved.assigned_rider_id,rider.id);
console.log('Delivered OK');

const sup = await fetch(`${cleanUrl}/api/support/ask`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}` },
  body: JSON.stringify({ order_id: order.id, question: 'Where is my order?' }),
});
const supData = await sup.json();
if (sup.status !== 200 || !supData.answer.includes('DELIVERED')) throw new Error(`support check failed: ${JSON.stringify(supData)}`);
console.log('Support AI OK:', supData.mode);
EOF
fi
