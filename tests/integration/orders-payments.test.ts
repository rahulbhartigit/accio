import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/common/config.js';
import { db } from '../../src/common/db.js';
import { computeWebhookSignature } from '../../src/modules/payments/signature.js';

describe('M2 Orders, idempotency, state machine & M3 payments webhook', () => {
  let app: FastifyInstance;
  const userIds: string[] = [];
  const orderIds: string[] = [];
  const eventIds: string[] = [];

  let customerToken: string;
  let customerId: string;
  let restaurantToken: string;
  let restaurantId: string;
  let riderToken: string;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();

    const cust = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Cust',
        email: `ord-c-${randomUUID()}@example.test`,
        password: 'password1234',
        role: 'customer',
        lat: 28.625,
        lng: 77.219,
      },
    });
    customerToken = cust.json().token;
    customerId = cust.json().user.id;
    userIds.push(customerId);

    const rest = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Pizza Place',
        email: `ord-r-${randomUUID()}@example.test`,
        password: 'password1234',
        role: 'restaurant',
        lat: 28.6139,
        lng: 77.2090,
      },
    });
    restaurantToken = rest.json().token;
    restaurantId = rest.json().user.id;
    userIds.push(restaurantId);

    const rider = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Rider',
        email: `ord-d-${randomUUID()}@example.test`,
        password: 'password1234',
        role: 'rider',
      },
    });
    riderToken = rider.json().token;
    userIds.push(rider.json().user.id);
  });

  afterAll(async () => {
    if (eventIds.length > 0) {
      await db.query('DELETE FROM payment_events WHERE event_id = ANY($1::text[])', [eventIds]);
    }
    if (orderIds.length > 0) {
      await db.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
    }
    if (userIds.length > 0) {
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    }
    await app.close();
  });

  function signBody(rawBody: string, secret = config.PAYMENT_WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1_000)) {
    const sig = computeWebhookSignature(secret, ts, rawBody);
    return `t=${ts},v1=${sig}`;
  }

  it('requires Idempotency-Key and returns identical order across 20 concurrent requests', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { restaurant_id: restaurantId, total: 45000 },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const key = `idem-${randomUUID()}`;
    const payload = {
      restaurant_id: restaurantId,
      items: [{ name: 'Margherita', quantity: 2, unit_price: 22500 }],
    };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${customerToken}`,
            'idempotency-key': key,
          },
          payload,
        }),
      ),
    );

    const ids = new Set(responses.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    for (const r of responses) {
      expect(r.statusCode).toBe(201);
      expect(r.json().status).toBe('PLACED');
      expect(r.json().total).toBe(45000);
    }

    const orderId = [...ids][0] as string;
    orderIds.push(orderId);

    // Same key, different body -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': key,
      },
      payload: { restaurant_id: restaurantId, total: 99999 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('guards PLACED->ACCEPTED behind HMAC-verified payment webhook and handles replays/mismatches', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': `pay-${randomUUID()}`,
      },
      payload: { restaurant_id: restaurantId, total: 30000 },
    });
    expect(createRes.statusCode).toBe(201);
    const orderId = createRes.json().id as string;
    orderIds.push(orderId);

    // Pre-payment accept -> 409 PAYMENT_REQUIRED
    const prePay = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prePay.statusCode).toBe(409);
    expect(prePay.json().error.code).toBe('PAYMENT_REQUIRED');

    // Forged signature -> 401
    const rawValid = `{\n  "id": "evt_${randomUUID()}",\n  "type": "payment.succeeded",\n  "data": { "order_id": "${orderId}", "amount": 30000 }\n}`;
    const eventId = (JSON.parse(rawValid) as { id: string }).id;
    eventIds.push(eventId);

    const forged = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signBody(rawValid, 'wrong_secret'),
      },
      payload: rawValid,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // Stale timestamp -> 401
    const stale = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signBody(rawValid, config.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1_000) - 600),
      },
      payload: rawValid,
    });
    expect(stale.statusCode).toBe(401);

    // Amount mismatch -> 400 (does NOT poison event_id!)
    const rawMismatch = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1 },
    });
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signBody(rawMismatch),
      },
      payload: rawMismatch,
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // Unknown order -> 404
    const rawUnknown = JSON.stringify({
      id: `evt_unk_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: randomUUID(), amount: 30000 },
    });
    const unknownOrder = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signBody(rawUnknown),
      },
      payload: rawUnknown,
    });
    expect(unknownOrder.statusCode).toBe(404);

    // Valid webhook with pretty-printed raw JSON (reusing eventId after rejected mismatch!)
    const ok = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signBody(rawValid),
      },
      payload: rawValid,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ received: true, status: 'applied' });

    // Replay same event_id with fresh signature -> 200 duplicate
    const replay = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signBody(rawValid),
      },
      payload: rawValid,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ received: true, status: 'duplicate' });

    // Illegal jump PLACED -> READY -> 409 INVALID_TRANSITION
    const badJump = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(badJump.statusCode).toBe(409);
    expect(badJump.json().error.code).toBe('INVALID_TRANSITION');

    // Now PLACED -> ACCEPTED -> READY succeeds
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('ACCEPTED');
    expect(accepted.json().payment_status).toBe('SUCCEEDED');

    // Rider cannot call READY
    const riderForbidden = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${riderToken}` },
      payload: { status: 'READY' },
    });
    expect(riderForbidden.statusCode).toBe(403);

    const ready = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('READY');
    expect(ready.json().dispatch_state).toBe('SEARCHING');

    // Cancel unassigned READY order by customer succeeds and marks payment REFUNDED
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { status: 'CANCELLED', reason: 'Changed mind' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe('CANCELLED');
    expect(cancelled.json().payment_status).toBe('REFUNDED');
  });
});
