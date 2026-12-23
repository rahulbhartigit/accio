import { pruneSpatial } from '../../src/modules/locations/spatial.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { issueToken } from '../../src/common/auth.js';
import { config } from '../../src/common/config.js';
import { db } from '../../src/common/db.js';
import { redis } from '../../src/common/redis.js';
import { findNearestOnlineRiders, flushLocationHistory, REDIS_KEYS, seedRiderLocation, setRiderActiveOrder } from '../../src/modules/locations/service.js';
import { computeWebhookSignature } from '../../src/modules/payments/signature.js';
import { toolGetRiderLocationAndEta } from '../../src/modules/support-ai/tools.js';
import { replayTrackingEvents, publishTrackingEvent, streamKey } from '../../src/modules/tracking/publisher.js';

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
  let rider2Token: string;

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
    rider2Token = r2.json().token;
    userIds.push(rider2Id);
  });

  afterAll(async () => {
    // Persist queued samples before deleting their referenced riders and orders.
    await flushLocationHistory();
    if (orderIds.length > 0) {
      await db.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
      for (const oid of orderIds) {
        await redis.del(`track:stream:${oid}`, REDIS_KEYS.orderEtaState(oid));
      }
    }
    if (userIds.length > 0) {
      await redis.del(...[rider1Id, rider2Id].flatMap((id) => [REDIS_KEYS.riderActiveOrders(id), REDIS_KEYS.riderPos(id), REDIS_KEYS.onlineSince(id)]));
      await pruneSpatial(userIds, Number.MAX_SAFE_INTEGER);
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    }
    await app.close();
  });

  it('rejects bad GPS fixes without changing heartbeat, position, history or index', async () => {
    const now = Date.now();
    const submit = (fields: Record<string, unknown>) => app.inject({
      method: 'POST', url: `/api/riders/${rider1Id}/location`,
      headers: { authorization: `Bearer ${rider1Token}` },
      payload: { lat: 28.6139, lng: 77.21, sequence: 2, timestamp: now, ...fields },
    });
    expect((await submit({ sequence: 1, timestamp: new Date(now - 1000).toISOString(), accuracy_m: 7 })).statusCode).toBe(200);
    const state = () => Promise.all([
      redis.hgetall(REDIS_KEYS.riderPos(rider1Id)), redis.zscore(REDIS_KEYS.ridersLastSeen, rider1Id),
      redis.zscore(REDIS_KEYS.ridersGeo, rider1Id), redis.xlen(REDIS_KEYS.historyQueue),
      redis.hget('riders:h3:membership', rider1Id),
    ]);
    const before = await state();
    await redis.expire(REDIS_KEYS.onlineSince(rider1Id), 10);
    for (const bad of [{ sequence: 1 }, { sequence: -1 }, { timestamp: 'xxx' }, { timestamp: now - 2000 },
      { timestamp: now + 60_000 }, { timestamp: now - 61_000 }, { accuracy_m: 150 }, { lat: 29 }, { speed_kmh: 180 }]) {
      expect((await submit(bad)).statusCode).toBe(400);
      expect(await state()).toEqual(before);
    }
    expect(await redis.ttl(REDIS_KEYS.onlineSince(rider1Id))).toBeLessThanOrEqual(10);
    expect((await submit({ timestamp: now / 1000 })).statusCode).toBe(200);
    await redis.del(REDIS_KEYS.onlineSince(rider1Id));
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

  async function assignOrder(status: 'READY' | 'PICKED_UP') {
    const created = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': randomUUID() },
      payload: { restaurant_id: restaurantId, total: 500 },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    orderIds.push(id);
    await db.query(
      `UPDATE orders SET status = $2, payment_status = 'SUCCEEDED', assigned_rider_id = $3,
       dispatch_state = 'ASSIGNED', eta_minutes = 7 WHERE id = $1`, [id, status, rider2Id],
    );
    await db.query('UPDATE riders SET active_load = active_load + 1 WHERE id = $1', [rider2Id]);
    await setRiderActiveOrder(rider2Id, id);
    return id;
  }

  async function simulateElapsedTravel(id: string, ms: number) {
    const key = REDIS_KEYS.riderPos(id);
    if (await redis.hexists(key, 'fix_ms')) await redis.hset(key, 'fix_ms', Date.now() - ms);
  }

  async function pingRider(lat: number) {
    // Tracking fixtures compress minutes of travel into a single tick.
    await simulateElapsedTravel(rider2Id, 600_000);
    const response = await app.inject({
      method: 'POST', url: `/api/riders/${rider2Id}/location`,
      headers: { authorization: `Bearer ${rider2Token}` }, payload: { lat, lng: 77.21 },
    });
    expect(response.statusCode).toBe(200);
    return response.json().active_orders_updated;
  }

  async function finishOrder(id: string, status: 'CANCELLED' | 'DELIVERED') {
    const token = status === 'CANCELLED' ? restaurantToken : rider2Token;
    const response = await app.inject({
      method: 'POST', url: `/api/orders/${id}/status`,
      headers: { authorization: `Bearer ${token}` }, payload: { status },
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  it('caches idle riders and invalidates the idle result on assignment', async () => {
    const key = REDIS_KEYS.riderActiveOrders(rider2Id);
    expect(await pingRider(28.61)).toBe(0);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    const lookups = vi.spyOn(db, 'query');
    try {
      expect(await pingRider(28.61)).toBe(0);
      expect(lookups).not.toHaveBeenCalled();
    } finally {
      lookups.mockRestore();
    }
    const ready = await assignOrder('READY');
    expect(await pingRider(28.62)).toBe(1);
    await finishOrder(ready, 'CANCELLED');
  });

  it('restores both active orders and resumes location events after Redis expiry', async () => {
    const key = REDIS_KEYS.riderActiveOrders(rider2Id);
    const ready = await assignOrder('READY');
    const picked = await assignOrder('PICKED_UP');
    expect(await pingRider(28.62)).toBe(2);
    await redis.expire(key, 0);
    expect(await pingRider(28.625)).toBe(2);
    expect((await redis.smembers(key)).sort()).toEqual([ready, picked].sort());
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    for (const id of [ready, picked]) {
      const events = await replayTrackingEvents(id, '0-0');
      expect(events.at(-1)).toMatchObject({ event: 'location', data: { lat: 28.625, eta_minutes: expect.any(Number) } });
    }
    await finishOrder(ready, 'CANCELLED');
    await finishOrder(picked, 'DELIVERED');
  });

  it('does not overwrite a delivered ETA when a sampled update waits on the order lock', async () => {
    const id = await assignOrder('PICKED_UP');
    const delivery = await db.connect();
    try {
      await delivery.query('BEGIN');
      const lock = await delivery.query(
        `UPDATE orders SET status = 'DELIVERED', eta_minutes = 0 WHERE id = $1 RETURNING pg_backend_pid() AS pid`,
        [id],
      );
      await delivery.query('UPDATE riders SET active_load = active_load - 1 WHERE id = $1', [rider2Id]);
      // The ping still reads PICKED_UP until delivery commits.
      expect(await pingRider(28.623)).toBe(1);
      await vi.waitFor(async () => {
        const waiting = await db.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [lock.rows[0].pid],
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 3000 });
      await delivery.query('COMMIT');
    } finally {
      await delivery.query('ROLLBACK');
      delivery.release();
    }
    const result = await db.query('SELECT eta_minutes FROM orders WHERE id = $1 FOR UPDATE', [id]);
    expect(result.rows[0].eta_minutes).toBe(0);
    expect(await pingRider(28.624)).toBe(0);
  });

  it.each(['CANCELLED', 'DELIVERED'] as const)('hides later rider positions for %s orders', async (status) => {
    const id = await assignOrder(status === 'CANCELLED' ? 'READY' : 'PICKED_UP');
    const finished = await finishOrder(id, status);
    await pingRider(28.71);
    const response = await fetch(`${baseUrl}/api/orders/${id}/track`, {
      headers: { authorization: `Bearer ${customerToken}` }, signal: AbortSignal.timeout(3000),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    try {
      while (!raw.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        raw += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await reader.cancel();
    }
    const eta = status === 'CANCELLED' ? null : 0;
    expect(parseSseChunk(raw)[0]).toMatchObject({
      event: 'snapshot', data: { status, lat: null, lng: null, eta_minutes: eta },
    });
    expect(finished.eta_minutes).toBe(eta);
    const support = await toolGetRiderLocationAndEta(id, { callerId: finished.customer_id, callerRole: 'customer' });
    expect(support).toMatchObject({ lat: null, lng: null, rider_online: null, eta_minutes: eta });
  });

  it('keeps an idle tracking connection alive with SSE comment heartbeats', async () => {
    const id = await assignOrder('READY');
    const interval = config.SSE_HEARTBEAT_INTERVAL_MS;
    const controller = new AbortController();
    try {
      config.SSE_HEARTBEAT_INTERVAL_MS = 500;
      const response = await fetch(`${baseUrl}/api/orders/${id}/track`, {
        headers: { authorization: `Bearer ${customerToken}` },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let raw = '';
      while (!raw.includes(': ping\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        raw += decoder.decode(chunk.value, { stream: true });
      }
      expect(raw).toContain(': ping\n\n');
      expect(parseSseChunk(raw).map(e => e.event)).toEqual(['snapshot']);
    } finally {
      controller.abort();
      config.SSE_HEARTBEAT_INTERVAL_MS = interval;
      await finishOrder(id, 'CANCELLED');
    }
  });

  it('streams locations, replays every missed ID once, then sends the live delivery status', async ({ onTestFinished }) => {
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

    const stranger = await issueToken({ id: randomUUID(), role: 'customer' });
    const strangerDenied = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${stranger}` }, signal: AbortSignal.timeout(3000),
    });
    expect(strangerDenied.status).toBe(403);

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
    onTestFinished(() => controller.abort());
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
      await simulateElapsedTravel(rider1Id, 60_000);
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
    onTestFinished(() => replayController.abort());
    const replayRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: {
        authorization: `Bearer ${customerToken}`,
        'last-event-id': resumeId,
      },
      signal: AbortSignal.any([replayController.signal, AbortSignal.timeout(4000)]),
    });
    expect(replayRes.status).toBe(200);
    const replayReader = replayRes.body!.getReader();
    const replayDecoder = new TextDecoder();
    let raw = '';
    async function readFrames(count: number) {
      while (raw.split('\n\n').length <= count) {
        const chunk = await replayReader.read();
        if (chunk.done) break;
        raw += replayDecoder.decode(chunk.value, { stream: true });
      }
      return parseSseChunk(raw);
    }
    expect(await readFrames(locEvents.length - 1)).toEqual(locEvents.slice(1));
    const delivered = await app.inject({
      method: 'POST', url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider1Token}` }, payload: { status: 'DELIVERED' },
    });
    expect(delivered.statusCode).toBe(200);
    const events = await readFrames(locEvents.length);
    expect(events.slice(0, -1)).toEqual(locEvents.slice(1));
    expect(events.at(-1)).toMatchObject({
      event: 'status', data: { order_id: orderId, status: 'DELIVERED', eta_minutes: 0 },
    });
  });

  it('survives failure before history commit and replays an unacknowledged commit exactly once', async () => {
    await flushLocationHistory();
    const sampleId = randomUUID();
    const sample = { rider_id:rider1Id, order_id:null, lat:28, lng:77, recorded_at:new Date().toISOString() };
    await redis.xadd(REDIS_KEYS.historyQueue,'*','id',sampleId,'sample',JSON.stringify(sample));
    const count = async () => (await db.query('SELECT id FROM rider_location_history WHERE sample_id=$1',[sampleId])).rowCount;
    try {
      vi.spyOn(db,'query').mockRejectedValueOnce(new Error('database unavailable'));
      await expect(flushLocationHistory()).rejects.toThrow('database unavailable');
      expect(await count()).toBe(0);
      expect(await redis.xlen(REDIS_KEYS.historyQueue)).toBe(1);
      vi.spyOn(redis,'xdel').mockRejectedValueOnce(new Error('lost ack'));
      await expect(flushLocationHistory()).rejects.toThrow('lost ack');
      expect(await count()).toBe(1);
      expect(await redis.xlen(REDIS_KEYS.historyQueue)).toBe(1);
    } finally { vi.restoreAllMocks(); }
    await Promise.all([flushLocationHistory(),flushLocationHistory()]);
    expect(await count()).toBe(1);
    expect(await redis.xlen(REDIS_KEYS.historyQueue)).toBe(0);
  });

  it('drains the previous list format without overwriting a newer rider snapshot', async () => {
    const sample = { rider_id:rider1Id,order_id:null,lat:28,lng:77,recorded_at:new Date(Date.now()-120_000).toISOString() };
    await db.query('UPDATE riders SET last_lat=30,last_seen_at=now() WHERE id=$1',[rider1Id]);
    await redis.rpush('loc:history:queue',JSON.stringify(sample));
    expect(await flushLocationHistory()).toBe(1);
    expect((await db.query('SELECT last_lat FROM riders WHERE id=$1',[rider1Id])).rows[0].last_lat).toBe(30);
    expect(await redis.llen('loc:history:queue')).toBe(0);
  });

  it.each(['trimmed','lost','future','invalid','revoked'])('sends a fresh snapshot for a %s cursor and resumes authorized live updates', async mode => {
    const id = await assignOrder('READY');
    const key = streamKey(id);
    const cursor = await publishTrackingEvent(id,'status',{status:'READY'});
    await publishTrackingEvent(id,'location',{rider_id:rider1Id,lat:1,lng:1});
    if (mode === 'trimmed') await redis.xtrim(key,'MAXLEN',1);
    if (mode === 'lost') await redis.del(key);
    const res = await fetch(`${baseUrl}/api/orders/${id}/track`, {
      headers: {authorization:'Bearer '+customerToken,
        'last-event-id': mode === 'future' ? '9999999999999-0' : mode === 'invalid' ? 'bad' : cursor!},
      signal:AbortSignal.timeout(4000),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let data = '';
    async function read(n: number) {
      while (parseSseChunk(data).length < n) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('unexpected end');
        data += decoder.decode(chunk.value);
      }
      return parseSseChunk(data);
    }
    try {
      expect((await read(1))[0]).toMatchObject({event:'snapshot',data:{rider_id:rider2Id}});
      await publishTrackingEvent(id,'location',{rider_id:rider1Id,lat:1,lng:1});
      await pingRider(28.619);
      expect((await read(2))[1]).toMatchObject({event:'location',data:{rider_id:rider2Id,lat:28.619}});
    } finally {
      await reader.cancel();
      await finishOrder(id,'CANCELLED');
    }
  });
});
