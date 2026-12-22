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
const [baseUrl, secret] = process.argv.slice(2);
const cleanUrl = baseUrl.replace(/\/$/, '');

const evalRes = await fetch(`${cleanUrl}/api/eval/actors`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 28.6139, lng: 77.2090 }, rider_capacity: 2 }),
});
if (evalRes.status !== 201) throw new Error(`eval/actors failed: ${evalRes.status}`);
const actors = await evalRes.json();
const rider = actors.riders[0];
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
console.log('Payment webhook HMAC OK');

await fetch(`${cleanUrl}/api/orders/${order.id}/status`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
  body: JSON.stringify({ status: 'ACCEPTED' }),
});
await fetch(`${cleanUrl}/api/orders/${order.id}/status`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
  body: JSON.stringify({ status: 'READY' }),
});

let offer = null;
for (let i = 0; i < 16; i += 1) {
  const offersRes = await fetch(`${cleanUrl}/api/riders/${rider.id}/offers`, {
    headers: { authorization: `Bearer ${rider.token}` },
  });
  const data = await offersRes.json();
  if (data.offers?.length > 0) { offer = data.offers[0]; break; }
  await new Promise((r) => setTimeout(r, 500));
}
if (!offer) throw new Error('no offer arrived for rider');
console.log('Offer received OK:', offer);

const acc = await fetch(`${cleanUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
  method: 'POST',
  headers: { authorization: `Bearer ${rider.token}` },
});
if (acc.status !== 200) throw new Error(`offer accept failed: ${acc.status}`);

await fetch(`${cleanUrl}/api/orders/${order.id}/status`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
  body: JSON.stringify({ status: 'PICKED_UP' }),
});
await fetch(`${cleanUrl}/api/riders/${rider.id}/location`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
  body: JSON.stringify({ lat: 28.616, lng: 77.211 }),
});
const deliv = await fetch(`${cleanUrl}/api/orders/${order.id}/status`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
  body: JSON.stringify({ status: 'DELIVERED' }),
});
if (deliv.status !== 200) throw new Error(`deliver failed: ${deliv.status}`);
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
