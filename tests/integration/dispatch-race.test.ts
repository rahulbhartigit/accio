import { trackingHub } from '../../src/modules/tracking/hub.js';
import { checkInvariants, gpsKey } from '../../src/modules/operations/health.js';
import { enqueueDispatchOrder } from '../../src/modules/dispatch/queues.js';
import { zoneFor, queueName } from '../../src/modules/dispatch/partitions.js';
import type { PoolClient } from 'pg';
import { withTransaction } from '../../src/common/db.js';
import { checkAssignment } from '../../src/modules/dispatch/recovery.js';
import { getOrderById, transitionOrderStatus } from '../../src/modules/orders/service.js';
import { flushOutbox, stageEvent } from '../../src/modules/tracking/outbox.js';
import { replayTrackingEvents } from '../../src/modules/tracking/publisher.js';
import { pruneSpatial } from '../../src/modules/locations/spatial.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { onTestFinished, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { issueToken } from '../../src/common/auth.js';
import { config } from '../../src/common/config.js';
import { db } from '../../src/common/db.js';
import { redis } from '../../src/common/redis.js';
import { closeDispatchQueues, getDispatchQueue } from '../../src/modules/dispatch/queues.js';
import { acceptOffer, expireOffer, processDispatchJob, processDispatchBatch, prepareUpcomingOrders, runSweeperTick } from '../../src/modules/dispatch/service.js';
import { startDispatchWorkers, type WorkerHandle } from '../../src/modules/dispatch/worker-runtime.js';
import { REDIS_KEYS, seedRiderLocation } from '../../src/modules/locations/service.js';

describe('G1 Dispatch correctness & race tests', () => {
  let app: FastifyInstance;
  const userIds: string[] = [];
  const orderIds: string[] = [];
  const dummyHash = `scrypt$${randomBytes(16).toString('hex')}$${randomBytes(64).toString('hex')}`;

  beforeAll(async () => {
    app = await buildApp();
    await app.listen({host:'127.0.0.1',port:0});
  });

  afterAll(async () => {
    await closeDispatchQueues();
    if (orderIds.length > 0) {
      await db.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
    }
    if (userIds.length > 0) {
      await pruneSpatial(userIds, Number.MAX_SAFE_INTEGER);
      await redis.del(...userIds.map(REDIS_KEYS.onlineSince));
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    }
    await app.close();
  });

  async function seedActor(role: 'customer' | 'restaurant' | 'rider', lat: number, lng: number, capacity = 2) {
    const id = randomUUID();
    userIds.push(id);
    await db.query(
      `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, `g1-${role}-${id}@tomato.local`, dummyHash, `G1 ${role}`, role, lat, lng],
    );
    if (role === 'restaurant') {
      await db.query('INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)', [id, 'G1 Rest', lat, lng]);
    } else if (role === 'rider') {
      await db.query('INSERT INTO riders (id, capacity, active_load, is_online) VALUES ($1, $2, 0, TRUE)', [id, capacity]);
      await seedRiderLocation(id, lat, lng);
    }
    const token = await issueToken({ id, role });
    return { id, token };
  }

  async function seedReadyOrder(customerId: string, restaurantId: string, lat = 28.6139, lng = 77.2090) {
    const id = randomUUID();
    orderIds.push(id);
    await db.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, payment_status, dispatch_state,
         total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ready_at
       )
       VALUES ($1, $2, $3, 'READY', 'SUCCEEDED', 'SEARCHING', 25000, $4, $5, $6, $7, NOW())`,
      [id, customerId, restaurantId, lat, lng, lat + 0.01, lng + 0.01],
    );
    return id;
  }

  async function makeRetryDue(orderId: string) {
    await db.query("UPDATE orders SET next_dispatch_at = NOW() - INTERVAL '1 second' WHERE id = $1", [orderId]);
  }

  it('recovers a lost escalated retry only after cooldown and starts a new round', async () => {
    const cust = await seedActor('customer', 12, 77);
    const rest = await seedActor('restaurant', 12, 77);
    const rider = await seedActor('rider', 12, 77, 1);
    const orderId = await seedReadyOrder(cust.id, rest.id, 12, 77);
    const { offerId } = await processDispatchJob(orderId);
    await db.query('UPDATE offers SET expires_at = NOW() WHERE id = $1', [offerId]);
    expect((await expireOffer(offerId!)).expired).toBe(true);
    const queue = getDispatchQueue();
    const jobs = async () => (await queue.getJobs(['waiting', 'delayed'])).filter(j => j.data.orderId === orderId);
    // Handle the expiry job manually so we can simulate losing the delayed retry.
    await (await jobs())[0]!.remove();
    await db.query('UPDATE orders SET dispatch_attempts = $2 WHERE id = $1', [orderId, config.DISPATCH_MAX_ATTEMPTS - 1]);
    expect((await processDispatchJob(orderId)).kind).toBe('RETRY');
    const delayed = await jobs();
    expect(delayed).toHaveLength(1);
    expect(delayed[0]!.delay).toBe(30_000);
    await delayed[0]!.remove();
    await runSweeperTick();
    expect(await jobs()).toHaveLength(0);
    expect((await processDispatchJob(orderId)).kind).toBe('DONE');

    await makeRetryDue(orderId);
    await Promise.all([runSweeperTick(), runSweeperTick()]);
    expect(await jobs()).toHaveLength(1);
    const worker = startDispatchWorkers({ enableSweeper: false });
    try {
      await vi.waitFor(async () => {
        const result = await db.query(
          `SELECT f.rider_id, f.attempt_round, o.dispatch_round, o.dispatch_attempts, o.next_dispatch_at, r.active_load
           FROM offers f JOIN orders o ON o.id = f.order_id JOIN riders r ON r.id = f.rider_id
           WHERE o.id = $1 AND f.status = 'CREATED'`, [orderId],
        );
        expect(result.rows).toEqual([{
          rider_id: rider.id, attempt_round: 2, dispatch_round: 2, dispatch_attempts: 1, next_dispatch_at: null, active_load: 1,
        }]);
      }, { timeout: 3000 });
    } finally {
      await worker.close();
    }
  });

  it('does not let 200 closer stale GEO entries hide an available rider', async () => {
    const cust = await seedActor('customer', 13, 77);
    const rest = await seedActor('restaurant', 13, 77);
    const rider = await seedActor('rider', 13.01, 77);
    const orderId = await seedReadyOrder(cust.id, rest.id, 13, 77);
    const stale = Array.from({ length: 200 }, () => randomUUID());
    try {
      const pipeline = redis.pipeline();
      for (const id of stale) pipeline.geoadd(REDIS_KEYS.ridersGeo, 77, 13, id);
      await pipeline.exec();
      expect((await processDispatchJob(orderId)).riderId).toBe(rider.id);
    } finally {
      await redis.zrem(REDIS_KEYS.ridersGeo, ...stale);
    }
  });

  it.each(['before', 'after', 'concurrent'])('releases one reservation when cancelling %s acceptance', async (timing) => {
    const lat = { before: 14, after: 15, concurrent: 16 }[timing]!;
    const cust = await seedActor('customer', lat, 77);
    const rest = await seedActor('restaurant', lat, 77);
    const rider = await seedActor('rider', lat, 77);
    const other = await seedActor('rider', lat + 0.5, 77);
    const orderId = await seedReadyOrder(cust.id, rest.id, lat, 77);
    await db.query("INSERT INTO payments (order_id, amount, status) VALUES ($1, 25000, 'SUCCEEDED')", [orderId]);
    const { offerId } = await processDispatchJob(orderId);
    const second = await seedReadyOrder(cust.id, rest.id, lat, 77);
    expect((await processDispatchJob(second)).riderId).toBe(rider.id);
    const accept = (actor = rider) => app.inject({
      method: 'POST', url: `/api/riders/${actor.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${actor.token}` },
    });
    const cancel = (actor = rest) => app.inject({
      method: 'POST', url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actor.token}` }, payload: { status: 'CANCELLED' },
    });
    expect((await accept(other)).statusCode).toBe(403);
    let acceptedFirst = timing === 'after';
    if (timing === 'concurrent') {
      const [cancelled, accepted] = await Promise.all([cancel(), accept()]);
      expect(cancelled.statusCode).toBe(200);
      expect([200, 409]).toContain(accepted.statusCode);
      acceptedFirst = accepted.statusCode === 200;
      if (!acceptedFirst) expect(accepted.json().error.code).toBe('ORDER_CANCELLED');
    } else {
      if (timing === 'after') {
        expect((await accept()).statusCode).toBe(200);
        expect((await cancel(cust)).statusCode).toBe(409);
      }
      expect((await cancel()).statusCode).toBe(200);
    }
    const late = await accept();
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('ORDER_CANCELLED');
    expect((await expireOffer(offerId!)).expired).toBe(false);
    expect((await processDispatchJob(orderId)).kind).toBe('DONE');
    const final = await db.query(
      `SELECT o.status, o.dispatch_state, o.payment_status, p.status AS payment, r.active_load,
              f.status AS offer, o.assigned_rider_id
       FROM orders o JOIN offers f ON f.order_id = o.id JOIN riders r ON r.id = f.rider_id
       JOIN payments p ON p.order_id = o.id WHERE o.id = $1`, [orderId],
    );
    expect(final.rows).toEqual([{
      status: 'CANCELLED', dispatch_state: 'IDLE', payment_status: 'REFUNDED', payment: 'REFUNDED', active_load: 1,
      offer: acceptedFirst ? 'ACCEPTED' : 'CANCELLED', assigned_rider_id: acceptedFirst ? rider.id : null,
    }]);
  });

  it('creates exactly one offer when 5 workers race on the same order', async () => {
    const cust = await seedActor('customer', 28.70, 77.20);
    const rest = await seedActor('restaurant', 28.70, 77.20);
    const rider = await seedActor('rider', 28.701, 77.20, 2);
    const orderId = await seedReadyOrder(cust.id, rest.id, 28.70, 77.20);

    await Promise.all(Array.from({ length: 5 }, () => processDispatchJob(orderId)));

    const offers = await db.query<{ id: string; rider_id: string }>(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'CREATED'`, [orderId]);
    expect(offers.rowCount).toBe(1);
    expect(offers.rows[0]?.rider_id).toBe(rider.id);

    const riderRow = await db.query<{ active_load: number }>('SELECT active_load FROM riders WHERE id = $1', [rider.id]);
    expect(riderRow.rows[0]?.active_load).toBe(1);

    // Exact GET /api/riders/:id/offers test-hook shape: ONLY offer_id and order_id
    const res = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { offers: Array<Record<string, unknown>> };
    expect(body.offers).toHaveLength(1);
    expect(Object.keys(body.offers[0]!).sort()).toEqual(['offer_id', 'order_id']);
    expect(body.offers[0]).toEqual({ offer_id: offers.rows[0]!.id, order_id: orderId });
  });

  it('releases the assigned rider exactly once when two delivery requests race', async () => {
    const cust = await seedActor('customer', 17, 77);
    const rest = await seedActor('restaurant', 17, 77);
    const rider = await seedActor('rider', 17, 77);
    const orderId = await seedReadyOrder(cust.id, rest.id, 17, 77);
    const { offerId } = await processDispatchJob(orderId);
    await acceptOffer(rider.id, offerId!);
    const transition = (status: string) => app.inject({
      method: 'POST', url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` }, payload: { status },
    });
    expect((await transition('PICKED_UP')).statusCode).toBe(200);
    const delivered = await Promise.all([transition('DELIVERED'), transition('DELIVERED')]);
    expect(delivered.map(r => r.statusCode).sort()).toEqual([200, 409]);
    const result = await db.query(
      `SELECT o.status, o.eta_minutes, r.active_load FROM orders o JOIN riders r ON r.id = o.assigned_rider_id
       WHERE o.id = $1`, [orderId],
    );
    expect(result.rows).toEqual([{ status: 'DELIVERED', eta_minutes: 0, active_load: 0 }]);
    expect(await redis.sismember(REDIS_KEYS.riderActiveOrders(rider.id), orderId)).toBe(0);
  });

  it('respects capacity=1 when 5 orders race for the same single rider', async () => {
    const cust = await seedActor('customer', 28.80, 77.20);
    const rest = await seedActor('restaurant', 28.80, 77.20);
    const rider = await seedActor('rider', 28.8005, 77.20, 1);

    const oIds = await Promise.all(Array.from({ length: 5 }, () => seedReadyOrder(cust.id, rest.id, 28.80, 77.20)));
    await Promise.all(oIds.map((oid) => processDispatchJob(oid)));

    const riderRow = await db.query<{ active_load: number }>('SELECT active_load FROM riders WHERE id = $1', [rider.id]);
    expect(riderRow.rows[0]?.active_load).toBe(1);

    const createdOffers = await db.query(`SELECT id FROM offers WHERE rider_id = $1 AND status = 'CREATED'`, [rider.id]);
    expect(createdOffers.rowCount).toBe(1);
  });

  it('preserves gradual radius expansion and retry deadlines in nearest mode', async ({ onTestFinished }) => {
    const strategy = config.DISPATCH_STRATEGY;
    onTestFinished(() => { config.DISPATCH_STRATEGY = strategy; });
    config.DISPATCH_STRATEGY = 'nearest_available';
    const cust = await seedActor('customer', 22, 77);
    const rest = await seedActor('restaurant', 22, 77);
    const near = await seedActor('rider', 22.001, 77, 1);
    const far = await seedActor('rider', 22.04, 77, 1); // 4.4 km
    const first = await seedReadyOrder(cust.id, rest.id, 22, 77);
    expect((await processDispatchJob(first)).riderId).toBe(near.id);

    const next = await seedReadyOrder(cust.id, rest.id, 22, 77);
    const attempts = await Promise.all(Array.from({ length: 5 }, () => processDispatchJob(next)));
    expect(attempts.filter(a => a.kind === 'RETRY')).toHaveLength(1);
    expect(attempts.filter(a => a.kind === 'DONE')).toHaveLength(4);
    await makeRetryDue(next);
    expect((await processDispatchJob(next)).kind).toBe('RETRY');
    await makeRetryDue(next);
    expect(await processDispatchJob(next)).toMatchObject({ kind: 'OFFERED', riderId: far.id });
  });

  it.each(['nearest_available', 'weighted_greedy'] as const)(
    '%s handles a busy rider at 2.9 km and an idle alternative at 3.1 km', async (strategy) => {
      const original = config.DISPATCH_STRATEGY;
      onTestFinished(() => { config.DISPATCH_STRATEGY = original; });
      config.DISPATCH_STRATEGY = strategy;
      const lat = strategy === 'weighted_greedy' ? 18 : 19;
      const cust = await seedActor('customer', lat, 77);
      const rest = await seedActor('restaurant', lat, 77);
      const busy = await seedActor('rider', lat + 0.026, 77);
      const idle = await seedActor('rider', lat + 0.028, 77);
      const first = await seedReadyOrder(cust.id, rest.id, lat, 77);
      const initial = await processDispatchJob(first);
      expect(initial.riderId).toBe(busy.id);
      await acceptOffer(busy.id, initial.offerId!);
      const order = await seedReadyOrder(cust.id, rest.id, lat, 77);
      const outcomes = await Promise.all(Array.from({ length: 5 }, () => processDispatchJob(order)));
      const expected = strategy === 'weighted_greedy' ? idle.id : busy.id;
      expect(outcomes.filter(r => r.kind === 'OFFERED').map(r => r.riderId)).toEqual([expected]);
      const offers = await db.query('SELECT allocation_decision FROM offers WHERE order_id = $1', [order]);
      expect(offers.rowCount).toBe(1);
      const decision = offers.rows[0].allocation_decision;
      expect(decision.strategy).toBe(strategy);
      if (strategy === 'weighted_greedy') {
        expect(decision.selected).toMatchObject({ preferred: true, id: idle.id, local: false, acceptance: 0.8 });
        expect(decision.selected.score).toBeGreaterThan(0);
      } else expect(decision.reservedLoadBefore).toBe(1);
    },
  );

  it('rechecks capacity after routing and holds no database locks during the provider call', async ({ onTestFinished }) => {
    const original = config.OSRM_URL;
    onTestFinished(() => { config.OSRM_URL = original; vi.unstubAllGlobals(); });
    config.OSRM_URL = 'http://fixture.test';
    const cust = await seedActor('customer', 41, 77);
    const rest = await seedActor('restaurant', 41, 77);
    const near = await seedActor('rider', 41.001, 77, 1);
    const far = await seedActor('rider', 41.004, 77, 1);
    const order = await seedReadyOrder(cust.id, rest.id, 41, 77);
    let changed = false;
    vi.stubGlobal('fetch', async () => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE NOWAIT', [order]);
        await client.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE NOWAIT', [near.id]);
        await client.query('UPDATE riders SET active_load=1 WHERE id=$1', [near.id]);
        await client.query('COMMIT');
        changed = true;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      return Response.json({code:'Ok', durations:[[0],[10],[60]]});
    });
    const result = await processDispatchJob(order);
    expect(changed).toBe(true);
    expect(result.riderId).toBe(far.id);
    const decision = await db.query('SELECT allocation_decision FROM offers WHERE id=$1',[result.offerId]);
    expect(decision.rows[0].allocation_decision.selected).toMatchObject({source:'road', eta:1});
    await db.query('UPDATE riders SET active_load=0 WHERE id=$1',[near.id]);
  });

  it.each([true,false])('refuses another trip when food is overdue, accepted=%s', async accepted => {
    const lat = accepted ? 42 : 43;
    const cust = await seedActor('customer', lat, 77);
    const rest = await seedActor('restaurant', lat, 77);
    const rider = await seedActor('rider', lat, 77, 2);
    const first = await seedReadyOrder(cust.id,rest.id,lat,77);
    const offer = await processDispatchJob(first);
    if (accepted) await acceptOffer(rider.id,offer.offerId!);
    await db.query("UPDATE orders SET ready_at=now()-interval '25 minutes' WHERE id=$1",[first]);
    const next = await seedReadyOrder(cust.id,rest.id,lat,77);
    expect((await processDispatchJob(next)).kind).toBe('RETRY');
    expect((await db.query('SELECT active_load FROM riders WHERE id=$1',[rider.id])).rows[0].active_load).toBe(1);
  });

  it('immediately expands past a full rider and resets idle credit after a heartbeat gap', async () => {
    const cust = await seedActor('customer', 37, 77);
    const rest = await seedActor('restaurant', 37, 77);
    const near = await seedActor('rider', 37, 77, 1);
    const far = await seedActor('rider', 37.04, 77);
    const key = REDIS_KEYS.onlineSince(far.id);
    const old = Date.now() - 120_000;
    await redis.set(key, old, 'EX', 10);
    await seedRiderLocation(far.id, 37.04, 77);
    expect(await redis.get(key)).toBe(String(old));
    expect(await redis.ttl(key)).toBeGreaterThan(10);
    await redis.expire(key, 0);
    const now = Date.now();
    await seedRiderLocation(far.id, 37.04, 77, now);
    expect(await redis.get(key)).toBe(String(now));
    const dispatch = async () => processDispatchJob(await seedReadyOrder(cust.id, rest.id, 37, 77));
    expect((await dispatch()).riderId).toBe(near.id);
    expect((await dispatch()).riderId).toBe(far.id);
  });

  it('updates idle time on the final release and learns from a declined offer', async () => {
    const cust = await seedActor('customer', 20, 77);
    const rest = await seedActor('restaurant', 20, 77);
    const rider = await seedActor('rider', 20, 77);
    const seed = () => seedReadyOrder(cust.id, rest.id, 20, 77);
    const first = await processDispatchJob(await seed());
    const second = await processDispatchJob(await seed());
    await db.query("UPDATE riders SET idle_since = NOW() - INTERVAL '1 hour' WHERE id = $1", [rider.id]);
    const decline = (id: string) => app.inject({
      method: 'POST', url: `/api/riders/${rider.id}/offers/${id}/decline`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    const load = async () => (await db.query(
      "SELECT active_load, idle_since > NOW() - INTERVAL '1 minute' AS reset FROM riders WHERE id = $1", [rider.id],
    )).rows[0];
    expect((await decline(first.offerId!)).statusCode).toBe(200);
    expect(await load()).toEqual({ active_load: 1, reset: false });
    expect((await decline(second.offerId!)).statusCode).toBe(200);
    expect(await load()).toEqual({ active_load: 0, reset: true });
    const third = await processDispatchJob(await seed());
    const result = await db.query('SELECT allocation_decision FROM offers WHERE id = $1', [third.offerId]);
    expect(result.rows[0].allocation_decision.selected.acceptance).toBeCloseTo(4 / 7);
  });

  it('bypasses a locked top candidate without reserving the same slot twice', async () => {
    const cust = await seedActor('customer', 21, 77);
    const rest = await seedActor('restaurant', 21, 77);
    const near = await seedActor('rider', 21, 77, 1);
    const far = await seedActor('rider', 21.005, 77, 1);
    const order = await seedReadyOrder(cust.id, rest.id, 21, 77);
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [near.id]);
      expect((await processDispatchJob(order)).riderId).toBe(far.id);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const loads = await db.query('SELECT active_load FROM riders WHERE id = $1', [near.id]);
    expect(loads.rows[0].active_load).toBe(0);
  });

  it('bounds fast retries when the only available rider stays locked', async () => {
    const cust = await seedActor('customer', 23, 77);
    const rest = await seedActor('restaurant', 23, 77);
    const rider = await seedActor('rider', 23, 77);
    const orderId = await seedReadyOrder(cust.id, rest.id, 23, 77);
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [rider.id]);
      expect((await processDispatchJob(orderId)).kind).toBe('CONTENDED');
      for (let i = 1; i < config.DISPATCH_MAX_ATTEMPTS; i++) {
        await makeRetryDue(orderId);
        await processDispatchJob(orderId);
      }
      const order = await db.query('SELECT dispatch_state,shortage_minutes,incentive_points FROM orders WHERE id = $1', [orderId]);
      expect(order.rows[0]).toEqual({dispatch_state:'ESCALATED',shortage_minutes:0,incentive_points:0});
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    await makeRetryDue(orderId);
    expect((await processDispatchJob(orderId)).riderId).toBe(rider.id);
  });

  it.each(['accept', 'timeout'])('checks expiry after a lock wait during %s', async (action) => {
    const lat = action === 'accept' ? 24 : 25;
    const cust = await seedActor('customer', lat, 77);
    const rest = await seedActor('restaurant', lat, 77);
    const rider = await seedActor('rider', lat, 77, 1);
    const orderId = await seedReadyOrder(cust.id, rest.id, lat, 77);
    const { offerId } = await processDispatchJob(orderId);
    expect(offerId).toBeDefined();
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      const lock = await blocker.query('SELECT pg_backend_pid() AS pid FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const pending = action === 'accept'
        ? app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }).then((res) => ({ status: res.statusCode, code: res.json().error?.code }))
        : expireOffer(offerId!);

      // Move the deadline between transaction start and lock acquisition without a timing race.
      await vi.waitFor(async () => {
        const waiting = await db.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [lock.rows[0].pid],
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 3000 });
      await blocker.query('UPDATE offers SET expires_at = clock_timestamp() WHERE id = $1', [offerId]);
      await blocker.query('COMMIT');
      expect(await pending).toEqual(action === 'accept'
        ? { status: 409, code: 'OFFER_EXPIRED' }
        : { expired: true, redispatched: true });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const result = await db.query(
      `SELECT f.status, r.active_load, o.assigned_rider_id, o.dispatch_state
       FROM offers f JOIN orders o ON o.id = f.order_id JOIN riders r ON r.id = f.rider_id
       WHERE f.id = $1`, [offerId],
    );
    expect(result.rows[0]).toEqual({
      status: 'EXPIRED', active_load: 0, assigned_rider_id: null, dispatch_state: 'SEARCHING',
    });
  });

  it('handles accept vs expire collision atomically with zero corrupted state', async () => {
    const cust = await seedActor('customer', 28.90, 77.20);
    const rest = await seedActor('restaurant', 28.90, 77.20);
    const rider = await seedActor('rider', 28.9005, 77.20, 1);
    const orderId = await seedReadyOrder(cust.id, rest.id, 28.90, 77.20);

    const dispatchRes = await processDispatchJob(orderId);
    expect(dispatchRes.kind).toBe('OFFERED');
    const offerId = dispatchRes.offerId!;

    await db.query(`UPDATE offers SET expires_at = NOW() + INTERVAL '80 milliseconds' WHERE id = $1`, [offerId]);
    await new Promise((resolve) => setTimeout(resolve, 90));

    await Promise.allSettled([acceptOffer(rider.id, offerId), expireOffer(offerId)]);

    const offerRow = await db.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [offerId]);
    const orderRow = await db.query<{ assigned_rider_id: string | null }>('SELECT assigned_rider_id FROM orders WHERE id = $1', [orderId]);
    const riderRow = await db.query<{ active_load: number }>('SELECT active_load FROM riders WHERE id = $1', [rider.id]);

    if (offerRow.rows[0]?.status === 'ACCEPTED') {
      expect(orderRow.rows[0]?.assigned_rider_id).toBe(rider.id);
      expect(riderRow.rows[0]?.active_load).toBe(1);
    } else {
      expect(offerRow.rows[0]?.status).toBe('EXPIRED');
      expect(orderRow.rows[0]?.assigned_rider_id).toBeNull();
      expect(riderRow.rows[0]?.active_load).toBe(0);
    }
  });

  it('commits expiry, frees load, and returns 409 OFFER_EXPIRED on late accept', async () => {
    const cust = await seedActor('customer', 29.00, 77.20);
    const rest = await seedActor('restaurant', 29.00, 77.20);
    const rider1 = await seedActor('rider', 29.0005, 77.20, 1);
    const rider2 = await seedActor('rider', 29.003, 77.20, 1);
    const orderId = await seedReadyOrder(cust.id, rest.id, 29.00, 77.20);

    const dispatchRes = await processDispatchJob(orderId);
    expect(dispatchRes.riderId).toBe(rider1.id);
    const offerId = dispatchRes.offerId!;

    // Backdate expires_at while status is still CREATED (simulating delayed queue lag)
    const viewOrder = () => app.inject({
      method: 'GET', url: `/api/orders/${orderId}`, headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect((await viewOrder()).statusCode).toBe(200);
    await db.query(`UPDATE offers SET expires_at = NOW() - INTERVAL '2 seconds' WHERE id = $1`, [offerId]);
    expect((await viewOrder()).statusCode).toBe(403);

    const lateAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    // Expiry MUST have committed and released rider1's load
    const offerRow = await db.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [offerId]);
    expect(offerRow.rows[0]?.status).toBe('EXPIRED');

    const r1Load = await db.query<{ active_load: number }>('SELECT active_load FROM riders WHERE id = $1', [rider1.id]);
    expect(r1Load.rows[0]?.active_load).toBe(0);

    // Re-dispatch excludes rider1 and offers rider2
    const retry = await processDispatchJob(orderId);
    expect(retry.kind).toBe('OFFERED');
    expect(retry.riderId).toBe(rider2.id);

    // Duplicate idempotent accept by rider2 returns 200 and keeps active_load=1
    const acc1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2.id}/offers/${retry.offerId}/accept`,
      headers: { authorization: `Bearer ${rider2.token}` },
    });
    const acc2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2.id}/offers/${retry.offerId}/accept`,
      headers: { authorization: `Bearer ${rider2.token}` },
    });
    expect(acc1.statusCode).toBe(200);
    expect(acc2.statusCode).toBe(200);
    const r2Load = await db.query<{ active_load: number }>('SELECT active_load FROM riders WHERE id = $1', [rider2.id]);
    expect(r2Load.rows[0]?.active_load).toBe(1);
  });

  it('cascades offer timeout automatically when rider ignores offer', async () => {
    const prevTtl = config.OFFER_TTL_SECONDS;
    (config as { OFFER_TTL_SECONDS: number }).OFFER_TTL_SECONDS = 0.6;
    const worker: WorkerHandle = startDispatchWorkers({ concurrency: 4, enableSweeper: false });

    try {
      const cust = await seedActor('customer', 29.10, 77.20);
      const rest = await seedActor('restaurant', 29.10, 77.20);
      const rider1 = await seedActor('rider', 29.1005, 77.20, 1);
      const rider2 = await seedActor('rider', 29.103, 77.20, 1);
      const orderId = await seedReadyOrder(cust.id, rest.id, 29.10, 77.20);

      const first = await processDispatchJob(orderId);
      expect(first.riderId).toBe(rider1.id);

      // Wait for timeout worker to expire offer 1 and cascade to rider 2
      let secondOfferFound = false;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const res = await db.query<{ rider_id: string }>(`SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'CREATED'`, [orderId]);
        if (res.rows[0]?.rider_id === rider2.id) {
          secondOfferFound = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(secondOfferFound).toBe(true);
    } finally {
      (config as { OFFER_TTL_SECONDS: number }).OFFER_TTL_SECONDS = prevTtl;
      await worker.close();
    }
  });

  it.each(['nearest_available', 'weighted_greedy'] as const)('%s handles 300 concurrent READY orders / 100 riders with 0 double assignments and 0 capacity violations', async (strategy) => {
    const original = config.DISPATCH_STRATEGY;
    onTestFinished(() => { config.DISPATCH_STRATEGY = original; });
    config.DISPATCH_STRATEGY = strategy;
    const baseLat = strategy === 'weighted_greedy' ? 29.50 : 30.50;
    const baseLng = 77.50;
    const cust = await seedActor('customer', baseLat, baseLng);
    const rest = await seedActor('restaurant', baseLat, baseLng);

    // 100 riders (capacity 2 -> 200 total concurrent capacity for 300 orders!)
    const riderActors = await Promise.all(
      Array.from({ length: 100 }, (_, i) => {
        const dLat = ((i % 10) - 5) * 0.001;
        const dLng = (Math.floor(i / 10) - 5) * 0.001;
        return seedActor('rider', baseLat + dLat, baseLng + dLng, 2);
      }),
    );

    const raceOrderIds = await Promise.all(
      Array.from({ length: 300 }, () => seedReadyOrder(cust.id, rest.id, baseLat, baseLng)),
    );

    // Amplify contention with 4 concurrent dispatch invocations across all 300 orders
    await Promise.all(
      raceOrderIds.map((oid, idx) =>
        Promise.all([
          processDispatchJob(oid),
          idx % 3 === 0 ? processDispatchJob(oid) : Promise.resolve({ kind: 'DONE' as const }),
        ]),
      ),
    );

    // All riders accept every active offer they received
    await Promise.all(
      riderActors.map(async (rider) => {
        const active = await db.query<{ id: string }>(
          `SELECT id FROM offers WHERE rider_id = $1 AND status = 'CREATED'`,
          [rider.id],
        );
        await Promise.allSettled(active.rows.map((row) => acceptOffer(rider.id, row.id)));
      }),
    );

    const raceRiderIds = riderActors.map((r) => r.id);

    // INVARIANT 1: 0 orders with >1 ACCEPTED offer
    const doubleAccepted = await db.query(
      `SELECT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1`,
      [raceOrderIds],
    );
    expect(doubleAccepted.rowCount).toBe(0);

    // INVARIANT 2: 0 orders with >1 CREATED offer
    const doubleCreated = await db.query(
      `SELECT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'CREATED' GROUP BY order_id HAVING COUNT(*) > 1`,
      [raceOrderIds],
    );
    expect(doubleCreated.rowCount).toBe(0);

    // INVARIANT 3: 0 riders with active_load > capacity or < 0
    const overCap = await db.query(
      `SELECT id FROM riders WHERE id = ANY($1::uuid[]) AND (active_load > capacity OR active_load < 0)`,
      [raceRiderIds],
    );
    expect(overCap.rowCount).toBe(0);

    // INVARIANT 4: exact load reconciliation for every rider
    const reconcile = await db.query<{ id: string; active_load: number; actual_load: string }>(
      `SELECT r.id, r.active_load,
              (
                (SELECT COUNT(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'CREATED') +
                (SELECT COUNT(*) FROM orders o WHERE o.assigned_rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))
              )::text AS actual_load
       FROM riders r
       WHERE r.id = ANY($1::uuid[])`,
      [raceRiderIds],
    );
    for (const row of reconcile.rows) {
      expect(row.active_load).toBe(Number(row.actual_load));
    }

    // Sanity: 200 orders assigned (100% of total rider capacity!)
    const assignedCount = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM orders WHERE id = ANY($1::uuid[]) AND assigned_rider_id IS NOT NULL`,
      [raceOrderIds],
    );
    expect(Number(assignedCount.rows[0]?.count)).toBe(200);
  }, 60_000);

  async function dropout(lat: number) {
    const cust = await seedActor('customer', lat, 77);
    const rest = await seedActor('restaurant', lat, 77);
    const rider = await seedActor('rider', lat, 77);
    const id = await seedReadyOrder(cust.id,rest.id,lat,77);
    const offer = await processDispatchJob(id);
    await acceptOffer(rider.id,offer.offerId!);
    await redis.zadd(REDIS_KEYS.ridersLastSeen,Date.now()-90_000,rider.id);
    expect(await checkAssignment(id)).toBeUndefined();
    expect((await db.query('SELECT offline_since FROM orders WHERE id=$1',[id])).rows[0].offline_since).toBeInstanceOf(Date);
    await db.query("UPDATE orders SET offline_since=now()-interval '2 minutes' WHERE id=$1",[id]);
    return { id, rider, cust, offerId: offer.offerId! };
  }

  it('resets an observed dropout when a fresh heartbeat arrives during grace', async () => {
    const {id,rider} = await dropout(50);
    await seedRiderLocation(rider.id,50,77);
    await checkAssignment(id);
    expect((await db.query('SELECT offline_since,assigned_rider_id FROM orders WHERE id=$1',[id])).rows[0])
      .toEqual({offline_since:null,assigned_rider_id:rider.id});
  });

  it('retires one acceptance under competing watchdogs, revokes access and accepts one replacement', async () => {
    const {id,rider,offerId} = await dropout(51);
    const replacement = await seedActor('rider',51.001,77);
    const actions = await Promise.all(Array.from({length:5}, () => checkAssignment(id)));
    expect(actions.filter(Boolean)).toEqual(['REASSIGNED']);
    expect(await redis.sismember(REDIS_KEYS.riderActiveOrders(rider.id),id)).toBe(0);
    expect((await db.query('SELECT active_load FROM riders WHERE id=$1',[rider.id])).rows[0].active_load).toBe(0);
    await expect(acceptOffer(rider.id,offerId)).rejects.toMatchObject({code:'OFFER_NOT_ACTIVE'});
    await expect(getOrderById(id,rider.id,'rider')).rejects.toMatchObject({code:'FORBIDDEN'});
    await expect(transitionOrderStatus(id,'PICKED_UP',rider.id,'rider')).rejects.toMatchObject({code:'FORBIDDEN'});
    const next = await processDispatchJob(id);
    expect(next.riderId).toBe(replacement.id);
    await acceptOffer(replacement.id,next.offerId!);
    expect((await db.query('SELECT status FROM offers WHERE order_id=$1 ORDER BY status',[id])).rows)
      .toEqual([{status:'ACCEPTED'},{status:'REASSIGNED'}]);
  });

  it('preserves custody after pickup, alerts admin and customer once, resolves on delivery', async () => {
    const {id,rider,cust} = await dropout(52);
    await transitionOrderStatus(id,'PICKED_UP',rider.id,'rider');
    expect(await Promise.all([checkAssignment(id),checkAssignment(id)])).toContain('ALERTED');
    const alerts = (token: string) => app.inject({
      method:'GET',url:'/api/admin/delivery-alerts',headers:{authorization:'Bearer '+token},
    });
    expect((await alerts(cust.token)).statusCode).toBe(403);
    const admin = await issueToken({id:randomUUID(),role:'admin'});
    expect((await alerts(admin)).json().alerts).toEqual([expect.objectContaining({order_id:id,rider_id:rider.id})]);
    const events = await replayTrackingEvents(id,'0-0');
    expect(events.filter(e => e.data.support_alert)).toHaveLength(1);
    expect((await db.query('SELECT active_load FROM riders WHERE id=$1',[rider.id])).rows[0].active_load).toBe(1);
    await transitionOrderStatus(id,'DELIVERED',rider.id,'rider');
    expect((await alerts(admin)).json().alerts).toEqual([]);
  });

  it('serializes pickup against dropout without losing custody or releasing a second slot', async () => {
    const {id,rider} = await dropout(53);
    const [pickup, watchdog] = await Promise.allSettled([
      transitionOrderStatus(id,'PICKED_UP',rider.id,'rider'), checkAssignment(id),
    ]);
    expect(watchdog.status).toBe('fulfilled');
    const state = (await db.query(`SELECT o.status, o.assigned_rider_id, r.active_load FROM orders o
      CROSS JOIN riders r WHERE o.id=$1 AND r.id=$2`,[id,rider.id])).rows[0];
    if (pickup.status === 'fulfilled') {
      expect(state).toEqual({status:'PICKED_UP',assigned_rider_id:rider.id,active_load:1});
      expect(watchdog).toMatchObject({value:'ALERTED'});
    } else {
      expect(pickup.reason).toMatchObject({code:'FORBIDDEN'});
      expect(state).toEqual({status:'READY',assigned_rider_id:null,active_load:0});
    }
  });

  it('rolls back staged events and recovers crashes before publish and after publish before acknowledgment', async () => {
    const cust = await seedActor('customer',54,77);
    const rest = await seedActor('restaurant',54,77);
    const id = await seedReadyOrder(cust.id,rest.id,54,77);
    const stage = async (tx: PoolClient) => {
      await tx.query('UPDATE orders SET version=version+1 WHERE id=$1',[id]);
      await stageEvent(tx,id,'status',{status:'READY',dispatch_state:'SEARCHING'});
    };
    await expect(withTransaction(async tx => {
      await stage(tx);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await flushOutbox(id)).toBe(0);
    await withTransaction(stage);
    await withTransaction(stage);
    const error = vi.spyOn(console,'error').mockImplementation(() => undefined);
    try {
      vi.spyOn(redis,'eval').mockRejectedValueOnce(new Error('offline'));
      expect(await flushOutbox(id)).toBe(0);
      expect(error).toHaveBeenCalledOnce();
      expect(await replayTrackingEvents(id,'0-0')).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
    }
    const retry = () => db.query('UPDATE order_outbox SET due_at=now(),published_at=NULL WHERE order_id=$1',[id]);
    await retry();
    await Promise.all([flushOutbox(id),flushOutbox(id)]);
    const events = await replayTrackingEvents(id,'0-0');
    expect(events.map(e => e.data.version)).toEqual([2,3]);
    await retry();
    await flushOutbox(id);
    expect(await replayTrackingEvents(id,'0-0')).toEqual(events);
    expect(await getDispatchQueue().getJob('dispatch-'+id)).toBeDefined();
  });

  async function zone(lat:number) {
    const cust = await seedActor('customer',lat,77);
    const rest = await seedActor('restaurant',lat,77);
    return {
      cust,rest,
      ready: (offset=0) => seedReadyOrder(cust.id,rest.id,lat+offset,77),
      rider: (offset=0,capacity=1) => seedActor('rider',lat+offset,77,capacity),
    };
  }

  it('assigns the flexible order to a farther rider and fills both orders in one window',async () => {
    const z = await zone(-12);
    const near = await z.rider();
    const far = await z.rider(0.02);
    const flexible = await z.ready();
    const constrained = await z.ready(-0.02);
    await processDispatchBatch([flexible,constrained,flexible]);
    const offers = await db.query(`SELECT order_id,rider_id,allocation_decision->>'matching' AS method
      FROM offers WHERE order_id=ANY($1::uuid[])`,[[flexible,constrained]]);
    expect(offers.rows).toHaveLength(2);
    expect(offers.rows).toEqual(expect.arrayContaining([
      {order_id:flexible,rider_id:far.id,method:'min_cost_flow'},
      {order_id:constrained,rider_id:near.id,method:'min_cost_flow'},
    ]));
  });

  it('rechecks an incompatible second dropoff before consuming the remaining slot', async () => {
    const z = await zone(-13);
    const rider = await z.rider(0,2);
    const orders = [await z.ready(),await z.ready()];
    await db.query('UPDATE orders SET dropoff_lat=pickup_lat+0.04 WHERE id=$1',[orders[0]]);
    await db.query('UPDATE orders SET dropoff_lat=pickup_lat-0.04 WHERE id=$1',[orders[1]]);
    await processDispatchBatch(orders);
    expect((await db.query('SELECT active_load FROM riders WHERE id=$1',[rider.id])).rows[0].active_load).toBe(1);
    expect((await db.query('SELECT count(*)::int AS n FROM offers WHERE order_id=ANY($1::uuid[])',[orders])).rows[0].n).toBe(1);
  });

  it('replans a locked target and honors capacity when workers replay a batch', async () => {
    const z = await zone(-14);
    const locked = await z.rider();
    const a = await z.rider(0.002);
    const b = await z.rider(0.003);
    const ids = [await z.ready(),await z.ready()];
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE',[locked.id]);
      await Promise.all([processDispatchBatch(ids),processDispatchBatch(ids)]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const offers = await db.query('SELECT order_id,rider_id FROM offers WHERE order_id=ANY($1::uuid[])',[ids]);
    expect(offers.rows.map(r => r.rider_id).sort()).toEqual([a.id,b.id].sort());
    expect(offers.rows.map(r => r.order_id).sort()).toEqual([...ids].sort());
  });

  it('allocates scarce capacity by waiting age, not queue arrival order', async () => {
    const z = await zone(-15);
    const rider = await z.rider();
    const recent = await z.ready();
    const old = await z.ready(0.01);
    await db.query("UPDATE orders SET ready_at=now()-interval '2 minutes' WHERE id=$1",[old]);
    await processDispatchBatch([recent,old]);
    expect((await db.query('SELECT order_id FROM offers WHERE rider_id=$1',[rider.id])).rows).toEqual([{order_id:old}]);
    expect((await getOrderById(recent,z.cust.id,'customer')).incentive_points).toBe(5);
  });

  it('lets a distant shortage commit while an older overlapping fallback is locked', async () => {
    const west = await zone(-43);
    const east = await zone(-44);
    const first = await west.ready();
    const neighbor = await west.ready(0.01);
    const distant = await east.ready();
    await db.query("UPDATE orders SET ready_at=now()-interval '1 minute' WHERE id=$1",[first]);
    const lock = await db.connect();
    let batch: Promise<void> | undefined;
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE',[first]);
      batch = processDispatchBatch([neighbor,distant,first]);
      await vi.waitFor(async () => {
        const result = await db.query(
          'SELECT id FROM orders WHERE id=ANY($1::uuid[]) AND next_dispatch_at IS NOT NULL',
          [[first,neighbor,distant]],
        );
        expect(result.rows).toEqual([{id:distant}]);
      },{timeout:4000});
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
      await batch;
    }
    const outcome = await db.query(
      'SELECT id,dispatch_attempts FROM orders WHERE id=ANY($1::uuid[]) ORDER BY ready_at',
      [[first,neighbor]],
    );
    expect(outcome.rows).toEqual([{id:first,dispatch_attempts:1},{id:neighbor,dispatch_attempts:1}]);
  });

  it('records each shortage once across independent areas and uses newly available capacity on retry', async () => {
    const west = await zone(-41);
    const east = await zone(-42);
    const full = await west.rider();
    const held = await west.ready();
    expect((await processDispatchJob(held)).riderId).toBe(full.id);
    const ids = [await west.ready(),await east.ready(),await west.ready(),await east.ready()];
    const replay = [...ids,ids[0]!];
    await Promise.all([processDispatchBatch(replay),processDispatchBatch([...ids].reverse())]);
    const state = await db.query(`
      SELECT dispatch_attempts, shortage_minutes, incentive_points, next_dispatch_at IS NOT NULL AS queued,
        (SELECT count(*)::int FROM order_outbox e WHERE e.order_id=o.id
          AND e.payload->>'reason'='RIDER_SHORTAGE' AND e.published_at IS NOT NULL) AS events
      FROM orders o WHERE id=ANY($1::uuid[])`,[ids]);
    expect(state.rows).toHaveLength(4);
    for (const row of state.rows) expect(row).toEqual({
      dispatch_attempts:1, shortage_minutes:1, incentive_points:5, queued:true, events:1,
    });
    const queued = await getDispatchQueue().getJobs(['delayed','waiting']);
    for (const id of ids) {
      expect(queued.filter(job => job.data.orderId === id && job.data.reason === 'RETRY')).toHaveLength(1);
    }
    const fresh = await east.rider();
    const older = ids[1]!;
    await db.query("UPDATE orders SET ready_at=now()-interval '2 minutes' WHERE id=$1",[older]);
    await Promise.all(ids.map(makeRetryDue));
    await processDispatchBatch([...ids].reverse());
    const offers = await db.query('SELECT rider_id,order_id FROM offers WHERE order_id=ANY($1::uuid[])',[ids]);
    expect(offers.rows).toEqual([{rider_id:fresh.id,order_id:older}]);
    const loads = await db.query('SELECT active_load FROM riders WHERE id=ANY($1::uuid[])',[[full.id,fresh.id]]);
    expect(loads.rows).toEqual([{active_load:1},{active_load:1}]);
  });

  it('publishes bounded shortage ETAs without immediate redispatch and clears them on acceptance', async () => {
    const z = await zone(-16);
    const id = await z.ready();
    expect((await processDispatchJob(id)).kind).toBe('RETRY');
    const first = await getOrderById(id,z.cust.id,'customer');
    expect(first.incentive_points).toBe(5);
    expect(first.eta_minutes).toBeGreaterThan(4);
    expect(await getDispatchQueue().getJob('dispatch-'+id)).toBeUndefined();
    expect((await processDispatchJob(id)).kind).toBe('DONE');
    expect((await replayTrackingEvents(id,'0-0')).map(e=>e.data.reason)).toEqual(['RIDER_SHORTAGE']);
    await db.query(`UPDATE orders SET dispatch_attempts=$2, shortage_minutes=29,incentive_points=95,
      next_dispatch_at=now() WHERE id=$1`,[id,config.DISPATCH_MAX_ATTEMPTS-1]);
    await processDispatchJob(id);
    const escalated = await getOrderById(id,z.cust.id,'customer');
    expect(escalated).toMatchObject({dispatch_state:'ESCALATED',incentive_points:100});
    expect(escalated.eta_minutes!).toBeGreaterThan(first.eta_minutes!);
    expect((await replayTrackingEvents(id,'0-0')).at(-1)?.data.shortage_minutes).toBe(30);
    const rider = await z.rider();
    await makeRetryDue(id);
    const offer = await processDispatchJob(id);
    expect((await getOrderById(id,rider.id,'rider')).incentive_points).toBe(100);
    await acceptOffer(rider.id,offer.offerId!);
    const assigned = await getOrderById(id,z.cust.id,'customer');
    expect(assigned.eta_minutes).toBeNull();
    expect(assigned.incentive_points).toBeUndefined();
  });

  it('previews near-ready orders without reserving and discards offline predictions at READY',async () => {
    const z = await zone(-17);
    const rider = await z.rider();
    const id = await z.ready();
    const key = 'dispatch:prep:'+id;
    await db.query("UPDATE orders SET status='ACCEPTED',accepted_at=now(),ready_at=NULL,dispatch_state='IDLE' WHERE id=$1",[id]);
    await prepareUpcomingOrders();
    expect(await redis.get(key)).toBeNull();
    await db.query("UPDATE orders SET accepted_at=now()-interval '9 minutes' WHERE id=$1",[id]);
    await prepareUpcomingOrders();
    expect(await redis.get(key)).toBe(rider.id);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    expect((await processDispatchJob(id)).kind).toBe('DONE');
    expect((await db.query('SELECT active_load FROM riders WHERE id=$1',[rider.id])).rows[0].active_load).toBe(0);
    await redis.zadd(REDIS_KEYS.ridersLastSeen,Date.now()-90_000,rider.id);
    const replacement = await z.rider(0.01);
    await transitionOrderStatus(id,'READY',z.rest.id,'restaurant');
    expect((await processDispatchJob(id)).riderId).toBe(replacement.id);
  });

  it('ignores stale versions and unpaid, cancelled or still-preparing orders in a batch',async () => {
    const z = await zone(-18);
    const r = await z.rider();
    const ids = [await z.ready(),await z.ready(),await z.ready()];
    expect((await processDispatchJob(ids[0]!,{riderId:r.id,version:0,size:2})).kind).toBe('CONFLICT');
    await db.query("UPDATE orders SET payment_status='PENDING' WHERE id=$1",[ids[0]]);
    await db.query("UPDATE orders SET status='CANCELLED' WHERE id=$1",[ids[1]]);
    await db.query("UPDATE orders SET status='ACCEPTED' WHERE id=$1",[ids[2]]);
    await processDispatchBatch(ids);
    expect((await processDispatchJob(ids[0]!)).kind).toBe('DONE');
    expect((await db.query('SELECT id FROM offers WHERE order_id=ANY($1::uuid[])',[ids])).rowCount).toBe(0);
  });

  it('limits live offer inboxes to the authenticated rider', async () => {
    const z=await zone(-34);
    const owner=await z.rider();
    const other=await z.rider();
    const url='/api/riders/'+owner.id+'/offers/stream';
    expect((await app.inject(url)).statusCode).toBe(401);
    for (const actor of [z.cust,z.rest,other]) {
      const response=await app.inject({url,headers:{authorization:'Bearer '+actor.token}});
      expect(response.statusCode).toBe(403);
    }
  });

  it('pushes fresh inboxes after creation, reconnect, acceptance and cancellation',async () => {
    const z=await zone(-35);
    const owner=await z.rider(0,2);
    const base=app.listeningOrigin;
    const url=base+'/api/riders/'+owner.id+'/offers/stream';
    const connect=async () => {
      const res=await fetch(url,{headers:{authorization:'Bearer '+owner.token,connection:'close'},signal:AbortSignal.timeout(6000)});
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader=res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let pending='';
      const inbox=async () => {
        while (!pending.includes('\n\n')) {
          const {done,value}=await reader.read();
          if(done) throw new Error('Stream closed early');
          pending+=value;
        }
        const end=pending.indexOf('\n\n');
        const frame=pending.slice(0,end);
        pending=pending.slice(end+2);
        expect(frame).toMatch(/^event: offers\ndata: /);
        return JSON.parse(frame.split('data: ')[1]!);
      };
      return {inbox,close:()=>reader.cancel()};
    };
    const first=await connect();
    const id=await z.ready();
    let offer;
    try {
      expect(await first.inbox()).toEqual({offers:[]});
      offer=await processDispatchJob(id);
      expect(await first.inbox()).toEqual({offers:[{order_id:id,offer_id:offer.offerId}]});
    } finally { await first.close(); }
    const resumed=await connect();
    try {
      expect(await resumed.inbox()).toEqual({offers:[{order_id:id,offer_id:offer.offerId}]});
      await acceptOffer(owner.id,offer.offerId!);
      expect(await resumed.inbox()).toEqual({offers:[]});
      const second=await z.ready();
      const created=await processDispatchJob(second);
      expect(await resumed.inbox()).toEqual({offers:[{order_id:second,offer_id:created.offerId}]});
      await transitionOrderStatus(second,'CANCELLED',z.rest.id,'restaurant','test');
      expect(await resumed.inbox()).toEqual({offers:[]});
    } finally { await resumed.close(); }
    await vi.waitFor(()=>expect(trackingHub.getUserClientCount(owner.id)).toBe(0));
  });

  describe('Phase 10 operations', () => {
    const pickup = [28.612340674159416,77.21062760801424] as const;
    const adjacent = [28.613994886906585,77.20776808826099] as const;
    async function setup() {
      const original = {...config};
      config.H3_CITY = 'ops'+randomBytes(5).toString('hex');
      config.DISPATCH_ZONES = 2;
      onTestFinished(async () => {
        await redis.del(gpsKey(),'ops:incidents:'+config.H3_CITY);
        Object.assign(config,original);
      });
      const customer = await seedActor('customer',...pickup);
      const rest = await seedActor('restaurant',...pickup);
      const rider = await seedActor('rider',...adjacent,1);
      const admin = await issueToken({id:randomUUID(),role:'admin'});
      const ready = () => seedReadyOrder(customer.id,rest.id,...pickup);
      const read = (url='/api/admin/operations', token=admin) =>
        app.inject({url,headers:{authorization:'Bearer '+token}});
      return {customer,rest,rider,read,ready};
    }

    it('keeps a single default queue and maps adjacent pickups to different partitions', () => {
      expect(queueName(0)).toBe('dispatch-order');
      const prior = config.DISPATCH_ZONES;
      onTestFinished(() => {config.DISPATCH_ZONES=prior;});
      config.DISPATCH_ZONES=2;
      expect([zoneFor(...pickup),zoneFor(...adjacent)]).toEqual([0,1]);
      expect(queueName(1)).toBe('dispatch-order-default-1');
    });

    it('isolates the backlog, recovers across an H3 boundary and redacts decisions',async () => {
      const {customer,rider,ready,read} = await setup();
      const id = await ready();
      const url = '/api/admin/orders/'+id+'/decisions';
      const shell = await app.inject('/ops');
      expect(shell.headers['content-security-policy']).toContain("default-src 'none'");
      expect(shell.body).not.toContain(id);
      for (const path of ['/api/admin/operations',url]) {
        expect((await app.inject(path)).statusCode).toBe(401);
        for (const token of [customer.token,rider.token]) expect((await read(path,token)).statusCode).toBe(403);
      }
      config.DISPATCH_WORKER_ZONE=1;
      const workers=[startDispatchWorkers({enableSweeper:false})];
      try {
        await enqueueDispatchOrder(id,'READY');
        const before=await read();
        expect(before.statusCode,before.body).toBe(200);
        expect(before.headers['cache-control']).toBe('no-store');
        expect(before.json().queues).toMatchObject([{zone:0,waiting:1},{zone:1,waiting:0}]);
        expect(before.body).not.toContain(rider.id);
        expect(before.json().cells).toEqual(expect.arrayContaining([
          expect.objectContaining({cell:'883da11429fffff',waiting:expect.any(Number)}),
          expect.objectContaining({cell:'883da11463fffff',available:expect.any(Number)}),
        ]));
        expect((await read(url)).json()).toEqual([]);
        config.DISPATCH_WORKER_ZONE=0;
        workers.push(startDispatchWorkers({enableSweeper:false}));
        await enqueueDispatchOrder(id,'SWEEP',{attemptKey:2});
        await vi.waitFor(async () => {
          expect((await read(url)).json()).toMatchObject([{status:'CREATED',
            decision:{zone:0,city:config.H3_CITY,version:4,selected:{score:expect.any(Number)}}}]);
        },{timeout:4000});
        const response = await read(url);
        expect(response.body).not.toContain(rider.id);
        const offer = response.json()[0].id;
        expect((await db.query('SELECT rider_id FROM offers WHERE id=$1',[offer])).rows[0].rider_id).toBe(rider.id);
        await acceptOffer(rider.id,offer);
        const after = (await read()).json();
        expect(after.assignment_seconds.at(-1).count).toBe(before.json().assignment_seconds.at(-1).count+1);
        expect(after.waiting).toBe(before.json().waiting-1);
        expect(after.fairness).toBeGreaterThan(0);
        expect(after.fairness).toBeLessThanOrEqual(1);
        expect((await read(url)).json()).toHaveLength(1);
      } finally {
        await Promise.all(workers.map(w=>w.close()));
      }
    });

    it('counts rejected sequence replays and removes stale supply',async () => {
      const {rider,read}=await setup();
      const ping=()=>app.inject({method:'POST',url:'/api/riders/'+rider.id+'/location',
        headers:{authorization:'Bearer '+rider.token},payload:{lat:adjacent[0],lng:adjacent[1],sequence:101}});
      expect((await ping()).statusCode).toBe(200);
      expect((await ping()).statusCode).toBe(400);
      await vi.waitFor(async ()=>expect((await read()).json().gps).toEqual({accepted:1,rejected:1}));
      const online=(await read()).json().online;
      await redis.zadd(REDIS_KEYS.ridersLastSeen,Date.now()-90000,rider.id);
      expect((await read()).json().online).toBe(online-1);
    });

    it('detects an outstanding reservation on an already assigned order and counts pending events',async () => {
      const {ready,rider,read}=await setup();
      const id=await ready();
      const before=(await read()).json();
      await db.query("UPDATE orders SET assigned_rider_id=$1,assigned_at=now() WHERE id=$2",[rider.id,id]);
      await db.query(`INSERT INTO offers(order_id,rider_id,status,attempt_round,distance_km,expires_at)
        VALUES($1,$2,'CREATED',1,1,now()+interval '30 seconds')`,[id,rider.id]);
      await withTransaction(tx => stageEvent(tx,id,'status',{status:'READY'}));
      const snapshot=(await read()).json();
      expect(snapshot.alerts).toContainEqual({code:'duplicates',count:before.invariants.duplicates+1});
      expect(snapshot.outbox.pending).toBe(before.outbox.pending+1);
      expect(snapshot.outbox.lag_seconds).toBeGreaterThanOrEqual(0);
      await db.query("UPDATE offers SET status='CANCELLED' WHERE order_id=$1",[id]);
      await db.query("UPDATE orders SET assigned_rider_id=NULL,assigned_at=NULL WHERE id=$1",[id]);
      expect((await read()).json().invariants).toEqual(before.invariants);
    });

    it('alerts on excess commitments even when the stored load is zero',async () => {
      const {rider,ready,read}=await setup();
      const ids=[await ready(),await ready()];
      const before=(await read()).json().invariants;
      await db.query(`INSERT INTO offers(order_id,rider_id,status,attempt_round,distance_km,expires_at)
        SELECT id,$1,'CREATED',1,1,now()+interval '1 minute' FROM orders WHERE id=ANY($2::uuid[])`,[rider.id,ids]);
      const log=vi.spyOn(console,'error').mockImplementation(()=>{});
      try {
        await checkInvariants();
        expect(log).toHaveBeenCalledWith('Critical dispatch invariant violation',expect.arrayContaining([
          {code:'over_capacity',count:before.over_capacity+1},{code:'load_drift',count:before.load_drift+1}]));
        expect(await redis.xlen('ops:incidents:'+config.H3_CITY)).toBe(1);
        await db.query("UPDATE offers SET status='CANCELLED' WHERE order_id=ANY($1::uuid[])",[ids]);
        expect((await read()).json().invariants).toEqual(before);
      } finally { log.mockRestore(); }
    });
  });
});
