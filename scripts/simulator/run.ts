import { createHmac, randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { DatabaseCheck, TrackingSample } from './checks.js';

export interface Options {
  streamOffers?: boolean;
  baseUrl: string;
  orders: number;
  riders: number;
  restaurants: number;
  customers: number;
  riderCapacity: number;
  durationSec: number;
  drainSec: number;
  webhookSecret: string;
  databaseUrl?: string;
  seed?: number;
  burstSize?: number;
}

const point = z.object({ lat: z.number(), lng: z.number() });
const actor = z.object({ id: z.string().uuid(), token: z.string().min(1) });
const rider = actor.extend({ capacity: z.number().int().positive() });
const order = z.object({ id: z.string().uuid(), pickup: point, dropoff: point, status: z.literal('PLACED') });
const offers = z.object({ offers: z.array(z.object({ offer_id: z.string().uuid(), order_id: z.string().uuid() })) });
type Rider = z.infer<typeof rider>;
type Trip = z.infer<typeof order> & { stage: 'pickup' | 'halfway' | 'dropoff' };

class HttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

class Failures {
  rateLimited = 0;
  errors = 0;
  byStep: Record<string, number> = {};

  record(step: string, error: unknown) {
    const status = error instanceof HttpError ? error.status : null;
    if (status === 429) this.rateLimited++;
    else this.errors++;
    const key = `${step}:${status ?? (error instanceof Error ? error.name : 'unknown')}`;
    this.byStep[key] = (this.byStep[key] ?? 0) + 1;
  }
}

// Schedule from each start time. Slow calls never overlap or cause catch-up bursts.
async function periodic(signal: AbortSignal, interval: number, offset: number, tick: () => Promise<void>) {
  let delay = offset;
  while (!signal.aborted) {
    try {
      await sleep(delay, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    const start = Date.now();
    await tick();
    delay = Math.max(0, interval - (Date.now() - start));
  }
}

export async function runSimulation(args: Options) {
  const failures = new Failures();
  const center = { lat: 28.6139, lng: 77.2090 };
  const requests: Record<string, number> = {};
  async function request(path: string, init: RequestInit, expected: number) {
    const response = await fetch(args.baseUrl + path, { signal: AbortSignal.timeout(10_000), ...init });
    if (response.status !== expected) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(response.status);
    }
    return response;
  }

  async function json<T>(step: string, path: string, token: string | null, schema: z.ZodType<T>, options: {
    body?: unknown;
    expected?: number;
    headers?: Record<string, string>;
    method?: 'POST' | 'GET';
  } = {}): Promise<T | null> {
    const { body, expected = 200, headers, method = 'POST' } = options;
    requests[step] = (requests[step] ?? 0) + 1;
    try {
      const init: RequestInit = { method, headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
      } };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await request(path, init, expected);
      return schema.parse(await res.json());
    } catch (error) {
      failures.record(step, error);
      return null;
    }
  }

  const actors = await json('seed', '/api/eval/actors', null, z.object({
    riders: z.array(rider).length(args.riders),
    customers: z.array(actor).length(args.customers),
    restaurants: z.array(actor).length(args.restaurants),
  }), { expected: 201, body: {
    riders: args.riders, restaurants: args.restaurants, customers: args.customers,
    near: center, rider_capacity: args.riderCapacity,
  } });
  if (!actors) throw new Error(`Actor seeding failed ${JSON.stringify(failures.byStep)}. Check ENABLE_EVAL_ENDPOINTS=true.`);
  const { riders, customers, restaurants } = actors;
  const database = args.databaseUrl ? new DatabaseCheck(args.databaseUrl, riders.map((r) => r.id)) : null;
  const stop = new AbortController();
  setMaxListeners(0, stop.signal); // two independently cancellable timers per rider
  const stream = new AbortController();
  const sample = new TrackingSample();
  let tracking: Promise<void> | undefined;
  const jobs: Promise<void>[] = [];
  const created = new Map<string, z.infer<typeof order>>();
  const ready = new Set<string>();
  const readyAt = new Map<string, number>();
  const assigned = new Map<string, string>();
  const latencies: number[] = [];
  let paid = 0;
  let delivered = 0;
  let doubles = 0;
  let overCapacity = 0;
  let foreignOffers = 0;
  let streamFallbacks = 0;

  async function transition(id: string, token: string, status: string) {
    return json(status, `/api/orders/${id}/status`, token,
      z.object({ id: z.literal(id), status: z.literal(status) }), { body: { status } });
  }

  async function place(index: number) {
    const customer = customers[index % customers.length]!;
    const restaurant = restaurants[index % restaurants.length]!;
    const total = 15_000 + (index % 5) * 5_000;
    // Keep the midpoint of the sampled trip above the one-minute ETA floor.
    const dropoff = index === 0 ? { lat: center.lat + 0.015, lng: center.lng } : undefined;
    const placed = await json('create', '/api/orders', customer.token, order, {
      body: { restaurant_id: restaurant.id, total, dropoff },
      expected: 201, headers: { 'idempotency-key': `sim-${randomUUID()}` },
    });
    if (!placed) return;
    const { id } = placed;
    if (created.has(id)) {
      failures.record('duplicate-order', new Error());
      return;
    }
    created.set(id, placed);
    const event = { id: `sim_evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', args.webhookSecret).update(`${ts}.${JSON.stringify(event)}`).digest('hex');
    const payment = await json('pay', '/api/payments/webhook', null, z.object({ status: z.literal('applied') }),
      { body: event, headers: { 'x-signature': `t=${ts},v1=${sig}` } });
    if (!payment) return;
    paid++;
    if (!await transition(id, restaurant.token, 'ACCEPTED')) return;
    if (index === 0) {
      requests.track = 1;
      tracking = request(`/api/orders/${id}/track`, {
        headers: { authorization: `Bearer ${customer.token}` }, signal: stream.signal,
      }, 200).then((response) => sample.read(response, id)).catch((error) => failures.record('track', error));
    }
    // The worker can publish an offer before the READY response reaches us.
    readyAt.set(id, Date.now());
    if (await transition(id, restaurant.token, 'READY')) ready.add(id);
  }

  function startRider(r: Rider, index: number) {
    const path = `/api/riders/${r.id}`;
    const trips: Trip[] = [];
    // Independent streams keep each rider's idle movement repeatable even
    // when poll responses arrive in a different order.
    let state = ((args.seed ?? 0) + index) >>> 0;
    const random = args.seed === undefined ? Math.random : () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let position = { lat: center.lat + ((index % 10) - 5) * 0.001, lng: center.lng + (Math.floor(index / 10) - 5) * 0.001 };

    async function poll() {
      const inbox = await json('offers', path + '/offers', r.token, offers, { method: 'GET' });
      if (inbox) await consume(inbox);
    }

    async function listen() {
      requests.offerStream = (requests.offerStream ?? 0)+1;
      const stalled = new AbortController();
      let watchdog = setTimeout(()=>stalled.abort(),10_000);
      try {
        const response = await request(path+'/offers/stream',{
          headers:{authorization:'Bearer '+r.token}, signal:AbortSignal.any([stop.signal,stalled.signal]),
        },200);
        if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
          throw new Error('Invalid offer stream');
        }
        let buffer = '';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          clearTimeout(watchdog);
          watchdog=setTimeout(()=>stalled.abort(),22_000);
          const frames = (buffer+chunk).split(/\r?\n\r?\n/);
          buffer = frames.pop()!;
          for (const frame of frames) {
            const data = frame.split(/\r?\n/).find(line => line.startsWith('data:'));
            if (data) await consume(offers.parse(JSON.parse(data.slice(5))));
          }
        }
      } catch {
        if (stop.signal.aborted) return;
      } finally {
        clearTimeout(watchdog);
        stalled.abort();
      }
      if (!stop.signal.aborted) {
        streamFallbacks++;
        await periodic(stop.signal,1500,0,poll);
      }
    }

    const seen = new Set<string>();
    async function consume(inbox:z.infer<typeof offers>) {
      for (const { offer_id, order_id } of inbox.offers) {
        if (seen.has(offer_id)) continue;
        const placed = created.get(order_id);
        if (!placed) {
          foreignOffers++;
          continue;
        }
        const accepted = await json('accept', `${path}/offers/${offer_id}/accept`, r.token,
          z.object({ assigned_rider_id: z.literal(r.id), order_id: z.literal(order_id), status: z.literal('ACCEPTED') }));
        if (!accepted) continue;
        seen.add(offer_id);
        const previous = assigned.get(order_id);
        if (previous) {
          if (previous !== r.id) doubles++;
          continue;
        }
        assigned.set(order_id, r.id);
        const start = readyAt.get(order_id);
        if (start !== undefined) latencies.push(Date.now() - start);
        trips.push({ ...placed, stage: 'pickup' });
        if (trips.length > r.capacity) overCapacity++;
      }
    }

    let sequence = 0;
    async function move() {
      const trip = trips[0];
      if (!trip) {
        position = { lat: position.lat + (random() - 0.5) * 0.0008, lng: position.lng + (random() - 0.5) * 0.0008 };
      } else if (trip.stage === 'pickup') {
        position = trip.pickup;
      } else if (trip.stage === 'halfway') {
        position = { lat: (trip.pickup.lat + trip.dropoff.lat) / 2, lng: (trip.pickup.lng + trip.dropoff.lng) / 2 };
      } else {
        position = trip.dropoff;
      }
      const ping = await json('location', path + '/location', r.token, z.object({ status: z.literal('OK') }),
        { body: { ...position, timestamp: Date.now(), sequence: ++sequence, speed_kmh: 25 } });
      if (!ping || !trip) return;
      if (trip.stage === 'pickup') {
        if (await transition(trip.id, r.token, 'PICKED_UP')) trip.stage = 'halfway';
      } else if (trip.stage === 'halfway') {
        trip.stage = 'dropoff';
      } else if (await transition(trip.id, r.token, 'DELIVERED')) {
        delivered++;
        trips.shift();
      }
    }

    const fraction = index / riders.length;
    jobs.push(periodic(stop.signal, 5000, fraction * 5000, move));
    jobs.push(args.streamOffers ? listen() : periodic(stop.signal, 1500, fraction * 1500, poll));
  }

  let reconciliation: Awaited<ReturnType<DatabaseCheck['finish']>> | null = null;
  try {
    riders.forEach(startRider);
    if (database) {
      jobs.push(periodic(stop.signal, 2000, 0, () => database.sample().catch((error) => failures.record('database', error))));
    }
    await Promise.all(Array.from({ length: args.orders }, async (_, index) => {
      const burstSize = args.burstSize ?? 1;
      await sleep(Math.floor(index / burstSize) * burstSize * args.durationSec * 1000 / args.orders);
      await place(index);
    }));
    const deadline = Date.now() + args.drainSec * 1000;
    while (delivered < ready.size && Date.now() < deadline) await sleep(200);
  } finally {
    stop.abort();
    const results = await Promise.allSettled(jobs);
    for (const job of results) if (job.status === 'rejected') failures.record('background', job.reason);
    const timer = setTimeout(() => stream.abort(), 3000);
    await tracking;
    clearTimeout(timer);
    if (database) {
      try {
        reconciliation = await database.finish([...created.keys()]);
      } catch (error) {
        failures.record('database', error);
      } finally {
        await database.close();
      }
    }
  }

  latencies.sort((a, b) => a - b);
  const percentile = (p: number) => latencies[Math.ceil(latencies.length * p / 100) - 1] ?? null;
  const unassigned = [...ready].filter((id) => !assigned.has(id)).length;
  const passed = !failures.errors && !failures.rateLimited && !doubles && !overCapacity && !foreignOffers &&
    created.size === args.orders && paid === args.orders && ready.size === args.orders &&
    latencies.length === args.orders && delivered === args.orders && sample.passed && (reconciliation?.passed ?? !database);
  return {
    passed, stream_fallbacks:streamFallbacks, requested_orders: args.orders, created_orders: created.size, paid_orders: paid, ready_orders: ready.size,
    assigned_orders: assigned.size, delivered_orders: delivered, unassigned_orders: unassigned,
    undelivered_orders: created.size - delivered, assignment_latency_ms: {
      p50: percentile(50), p95: percentile(95), p99: percentile(99), max: percentile(100),
    },
    double_assignments: doubles, capacity_violations: overCapacity, foreign_offers_skipped: foreignOffers,
    rate_limited_count: failures.rateLimited, errors_count: failures.errors, failures_by_step: failures.byStep, requests,
    tracking: { ...sample, passed: sample.passed }, database: reconciliation,
  };
}
