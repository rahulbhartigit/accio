import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSimulation, type Options } from '../../scripts/simulator/run.js';
import { TrackingSample } from '../../scripts/simulator/checks.js';

// Vitest's fake clock replaces global timers but not Node's promise timers.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, _: unknown, options?: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error('Cancelled')); };
    const timer = setTimeout(() => {
      options?.signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    options?.signal.addEventListener('abort', abort, { once: true });
  }),
}));

const options: Options = {
  baseUrl: 'http://localhost', orders: 1, riders: 1, customers: 1, restaurants: 1, riderCapacity: 2,
  durationSec: 1, drainSec: 75, webhookSecret: 'test',
};

function trackingResponse(id: string, etas = [4, 1]) {
  const frame = (event: string, data: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ order_id: id, ...data })}\n\n`;
  const body = frame('snapshot', {}) + ': ping\n\n' +
    etas.map((eta_minutes) => frame('location', { phase: 'TO_CUSTOMER', eta_minutes })).join('') +
    frame('status', { status: 'DELIVERED' });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function mockServer(offerAfterMs: number, failStep = '') {
  const start = Date.now();
  const id = randomUUID();
  const actor = { id: randomUUID(), token: 'fake-token' };
  const offer = { order_id: id, offer_id: randomUUID() };
  const locations: number[] = [];
  const polls: number[] = [];
  const positions: number[] = [];
  let assigned = false;
  let failed = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const elapsed = Date.now() - start;
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (path.endsWith('/actors')) {
      return Response.json({ riders: [{ ...actor, capacity: 2 }], restaurants: [actor], customers: [actor] }, { status: 201 });
    }
    if (path.endsWith('/orders')) {
      return Response.json({
        id, status: 'PLACED', pickup: { lat: 10, lng: 10 }, dropoff: { lat: 12, lng: 12 },
      }, { status: 201 });
    }
    if (path.endsWith('/track')) return trackingResponse(id);
    if (path.endsWith('/webhook')) return Response.json({ status: 'applied' });
    if (!failed && failStep && (path.endsWith('/' + failStep) || body.status === failStep)) {
      failed = true;
      if (failStep === 'offers') throw new TypeError('network');
      return new Response(null, { status: failStep === 'DELIVERED' ? 500 : 429 });
    }
    if (path.endsWith('/status')) return Response.json({ id, status: body.status });
    if (path.endsWith('/location')) {
      locations.push(elapsed);
      positions.push(body.lat);
      return Response.json({ status: 'OK' });
    }
    if (path.endsWith('/offers')) {
      polls.push(elapsed);
      return Response.json({ offers: !assigned && elapsed >= offerAfterMs ? [offer] : [] });
    }
    if (path.endsWith('/accept')) {
      assigned = true;
      return Response.json({ assigned_rider_id: actor.id, status: 'ACCEPTED', order_id: id });
    }
    throw new Error('unexpected path');
  }));
  return { locations, polls, positions };
}

describe('simulator pacing and reporting', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('polls independently of GPS, allows timeout recovery, and moves through pickup and dropoff', async () => {
    const { locations, polls, positions } = mockServer(31_000);
    const run = runSimulation(options);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(await run).toMatchObject({
      passed: true, delivered_orders: 1, rate_limited_count: 0, tracking: { passed: true },
    });
    expect(locations).toEqual(Array.from({ length: 10 }, (_, i) => i * 5000));
    expect(polls.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => i * 1500));
    expect(positions.slice(-3)).toEqual([10, 11, 12]);
  });

  it.each(['location', 'accept', 'PICKED_UP', 'DELIVERED', 'offers'])('fails even if a failed %s later recovers', async (step) => {
    mockServer(1000, step);
    const run = runSimulation(options);
    await vi.advanceTimersByTimeAsync(80_000);
    const summary = await run;
    const rateLimited = ['location', 'accept', 'PICKED_UP'].includes(step);
    expect(summary).toMatchObject({
      passed: false, delivered_orders: 1, rate_limited_count: rateLimited ? 1 : 0, errors_count: rateLimited ? 0 : 1,
    });
    expect(Object.keys(summary.failures_by_step)[0]).toMatch(new RegExp('^' + step + ':'));
  });

  it('keeps polling during a slow GPS request without overlapping location writes', async () => {
    const { locations, polls } = mockServer(1000);
    const send = fetch;
    let delayFirstPing = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await send(url, init);
      if (delayFirstPing && url.endsWith('/location')) {
        delayFirstPing = false;
        await new Promise((resolve) => setTimeout(resolve, 7000));
      }
      return response;
    });
    const run = runSimulation(options);
    await vi.advanceTimersByTimeAsync(80_000);
    expect((await run).passed).toBe(true);
    expect(polls.slice(0, 5)).toEqual([0, 1500, 3000, 4500, 6000]);
    expect(locations).toHaveLength(4);
    expect(locations[1]).toBeGreaterThanOrEqual(7000);
    expect(locations[2]! - locations[1]!).toBe(5000);
    expect(locations[3]! - locations[2]!).toBe(5000);
  });

  it('fails on unfinished orders with no successful latency samples', async () => {
    mockServer(Infinity);
    const run = runSimulation(options);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(await run).toMatchObject({
      passed: false, unassigned_orders: 1, undelivered_orders: 1, assignment_latency_ms: { p95: null },
    });
  });

  it('rejects rising, missing and out-of-bounds delivery ETAs', async () => {
    for (const etas of [[2, 4], [2, 2], [2], []]) {
      const sample = new TrackingSample();
      await sample.read(trackingResponse('id', etas), 'id');
      expect(sample.passed).toBe(false);
    }
    await expect(new TrackingSample().read(trackingResponse('id', [0]), 'id')).rejects.toThrow(/ETA/);
  });
});
