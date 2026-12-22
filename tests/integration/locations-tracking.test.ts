import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/common/config.js';
import { db } from '../../src/common/db.js';
import { redis } from '../../src/common/redis.js';
import { findNearestOnlineRiders, REDIS_KEYS, seedRiderLocation, setRiderActiveOrder } from '../../src/modules/locations/service.js';
import { computeWebhookSignature } from '../../src/modules/payments/signature.js';

interface ParsedSseEvent {
  id: string | null;
  event: string;
  data: Record<string, unknown>;
}

function parseSseChunk(raw: string): ParsedSseEvent[] {
  const frames = raw.split('\n\n').map((f) => f.trim()).filter((f) => f.length > 0 && !f.startsWith(':'));
  const events: ParsedSseEvent[] = [];
  for (const frame of frames) {
    let id: string | null = null;
    let event = 'message';
    let data = '{}';
    for (const line of frame.split('\n')) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data = line.slice(5).trim();
    }
    try {
      events.push({ id, event, data: JSON.parse(data) as Record<string, unknown> });
    } catch {
      // ignore non-json
    }
  }
  return events;
}

describe('M4 Locations & M6 Realtime SSE Tracking', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const userIds: string[] = [];
  const orderIds: string[] = [];

  let customerToken: string;
  let restaurantToken: string;
  let restaurantId: string;
  let rider1Id: string;
  let rider1Token: string;
  let rider2Id: string;

  beforeAll(async () => {
    app = await buildApp();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const cust = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Cust', email: `loc-c-${randomUUID()}@example.test`, password: 'password1234', role: 'customer', lat: 28.628, lng: 77.22 },
    });
    customerToken = cust.json().token;
    userIds.push(cust.json().user.id);

    const rest = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Rest', email: `loc-r-${randomUUID()}@example.test`, password: 'password1234', role: 'restaurant', lat: 28.6139, lng: 77.2090 },
    });
    restaurantToken = rest.json().token;
    restaurantId = rest.json().user.id;
    userIds.push(restaurantId);

    const r1 = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'R1', email: `loc-d1-${randomUUID()}@example.test`, password: 'password1234', role: 'rider' },
    });
    rider1Id = r1.json().user.id;
    rider1Token = r1.json().token;
    userIds.push(rider1Id);

    const r2 = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'R2', email: `loc-d2-${randomUUID()}@example.test`, password: 'password1234', role: 'rider' },
    });
    rider2Id = r2.json().user.id;
    userIds.push(rider2Id);
  });

  afterAll(async () => {
    if (orderIds.length > 0) {
      await db.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
      for (const oid of orderIds) {
        await redis.del(`track:stream:${oid}`, REDIS_KEYS.orderEtaState(oid));
      }
    }
    if (userIds.length > 0) {
      await redis.zrem(REDIS_KEYS.ridersGeo, ...userIds);
      await redis.zrem(REDIS_KEYS.ridersLastSeen, ...userIds);
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    }
    await app.close();
  });

  it('validates location bounds, enforces rider ownership, and excludes >60s offline riders', async () => {
    const badLat = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1Id}/location`,
      headers: { authorization: `Bearer ${rider1Token}` },
      payload: { lat: 95, lng: 77.2 },
    });
    expect(badLat.statusCode).toBe(400);

    const wrongRider = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2Id}/location`,
      headers: { authorization: `Bearer ${rider1Token}` },
      payload: { lat: 28.6139, lng: 77.2090 },
    });
    expect(wrongRider.statusCode).toBe(403);

    // rider2 is closer (0 km) but silent 61s ago; rider1 is online (0.3 km away)
    await seedRiderLocation(rider2Id, 28.6139, 77.2090, Date.now() - 61_000);
    await seedRiderLocation(rider1Id, 28.6165, 77.2090, Date.now());

    const found = await findNearestOnlineRiders(28.6139, 77.2090, 5, 10);
    const ids = found.map((c) => c.riderId);
    expect(ids).toContain(rider1Id);
    expect(ids).not.toContain(rider2Id);
  });

  it('streams snapshot, live location with falling ETA, enforces role auth, and replays via Last-Event-ID', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': `sse-${randomUUID()}` },
      payload: { restaurant_id: restaurantId, total: 20000 },
    });
    const orderId = createRes.json().id as string;
    orderIds.push(orderId);

    // Mark paid + accepted + ready + manually assign rider1 for focused SSE test
    const rawWebhook = JSON.stringify({
      id: `evt_sse_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 20000 },
    });
    const ts = Math.floor(Date.now() / 1_000);
    await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${computeWebhookSignature(config.PAYMENT_WEBHOOK_SECRET, ts, rawWebhook)}` },
      payload: rawWebhook,
    });
    await app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: { authorization: `Bearer ${restaurantToken}` }, payload: { status: 'ACCEPTED' } });
    await db.query(`UPDATE orders SET status = 'PICKED_UP', assigned_rider_id = $2, dispatch_state = 'ASSIGNED', picked_up_at = NOW() WHERE id = $1`, [orderId, rider1Id]);
    await setRiderActiveOrder(rider1Id, orderId);

    // Restaurant and rider MUST be denied SSE tracking (403)
    const restDenied = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${restaurantToken}` },
    });
    expect(restDenied.status).toBe(403);

    const riderDenied = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${rider1Token}` },
    });
    expect(riderDenied.status).toBe(403);

    // Open SSE stream as owning customer
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${customerToken}` },
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';

    const readUntil = async (predicate: (events: ParsedSseEvent[]) => boolean, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), Math.max(50, deadline - Date.now())),
          ),
        ]);
        if (res.value) {
          collected += decoder.decode(res.value, { stream: true });
        }
        const events = parseSseChunk(collected);
        if (predicate(events)) return events;
        if (res.done) break;
      }
      return parseSseChunk(collected);
    };

    const initialEvents = await readUntil((evts) => evts.some((e) => e.event === 'snapshot'));
    expect(initialEvents.some((e) => e.event === 'snapshot')).toBe(true);

    // Send 3 approaching rider pings
    const coords = [
      { lat: 28.6139, lng: 77.2090 },
      { lat: 28.6200, lng: 77.2140 },
      { lat: 28.6250, lng: 77.2180 },
    ];
    for (const c of coords) {
      const ping = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider1Id}/location`,
        headers: { authorization: `Bearer ${rider1Token}` },
        payload: c,
      });
      expect(ping.statusCode).toBe(200);
    }

    const withLocations = await readUntil((evts) => evts.filter((e) => e.event === 'location').length >= 3);
    const locEvents = withLocations.filter((e) => e.event === 'location');
    expect(locEvents.length).toBeGreaterThanOrEqual(3);
    const firstEta = Number(locEvents[0]!.data.eta_minutes);
    const lastEta = Number(locEvents[locEvents.length - 1]!.data.eta_minutes);
    expect(Number.isFinite(firstEta)).toBe(true);
    expect(lastEta).toBeGreaterThanOrEqual(1);
    expect(lastEta).toBeLessThanOrEqual(120);
    expect(lastEta).toBeLessThanOrEqual(firstEta);

    // Disconnect and resume from first location event ID using Last-Event-ID
    const resumeId = locEvents[0]!.id!;
    controller.abort();

    const replayController = new AbortController();
    const replayRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: {
        authorization: `Bearer ${customerToken}`,
        'last-event-id': resumeId,
      },
      signal: replayController.signal,
    });
    expect(replayRes.status).toBe(200);
    const replayReader = replayRes.body!.getReader();
    const firstChunk = await replayReader.read();
    replayController.abort();

    const replayedEvents = parseSseChunk(decoder.decode(firstChunk.value ?? new Uint8Array()));
    expect(replayedEvents.length).toBeGreaterThanOrEqual(1);
    expect(replayedEvents.some((e) => e.id === resumeId)).toBe(false);
    expect(replayedEvents.every((e) => e.event === 'location')).toBe(true);
  });
});
