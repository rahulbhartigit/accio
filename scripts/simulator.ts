import { createHmac, randomUUID } from 'node:crypto';

interface Args {
  baseUrl: string;
  orders: number;
  riders: number;
  restaurants: number;
  customers: number;
  riderCapacity: number;
  durationSec: number;
  webhookSecret: string;
}

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key?.startsWith('--') && value !== undefined && !value.startsWith('--')) {
      map.set(key.slice(2), value);
      i += 1;
    }
  }
  return {
    baseUrl: (map.get('base-url') ?? 'http://127.0.0.1:3000').replace(/\/$/, ''),
    orders: Number(map.get('orders') ?? 200),
    riders: Number(map.get('riders') ?? 100),
    restaurants: Number(map.get('restaurants') ?? 5),
    customers: Number(map.get('customers') ?? 50),
    riderCapacity: Number(map.get('rider-capacity') ?? 2),
    durationSec: Number(map.get('duration-sec') ?? 30),
    webhookSecret: map.get('webhook-secret') ?? process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  };
}

function signWebhook(secret: string, rawBody: string): string {
  const ts = Math.floor(Date.now() / 1_000);
  const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 10) / 10;
}

async function jsonRequest<T>(url: string, init: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body: body as T };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const center = { lat: 28.6139, lng: 77.2090 };

  console.info(`Simulator starting against ${args.baseUrl}: ${args.orders} orders, ${args.riders} riders (cap=${args.riderCapacity}), ${args.durationSec}s`);

  const evalRes = await jsonRequest<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>(`${args.baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: args.riders,
      restaurants: args.restaurants,
      customers: args.customers,
      near: center,
      rider_capacity: args.riderCapacity,
    }),
  });

  if (evalRes.status !== 201) {
    console.error('Failed to seed eval actors. Ensure ENABLE_EVAL_ENDPOINTS=true on target server.', evalRes.status, evalRes.body);
    process.exitCode = 1;
    return;
  }

  const { riders, restaurants, customers } = evalRes.body;
  const riderCoords = new Map<string, { lat: number; lng: number }>();
  const riderLoad = new Map<string, number>();
  const orderAssignedTo = new Map<string, string>();
  const orderReadyAt = new Map<string, number>();
  const assignmentLatenciesMs: number[] = [];

  let doubleAssignments = 0;
  let capacityViolations = 0;
  let rateLimitedCount = 0;
  let createdOrders = 0;
  let paidOrders = 0;
  let readyOrders = 0;
  let assignedOrders = 0;
  let deliveredOrders = 0;
  let errorsCount = 0;
  let running = true;

  for (let i = 0; i < riders.length; i += 1) {
    const r = riders[i]!;
    riderCoords.set(r.id, {
      lat: center.lat + ((i % 10) - 5) * 0.001,
      lng: center.lng + (Math.floor(i / 10) - 5) * 0.001,
    });
    riderLoad.set(r.id, 0);
  }

  // Background rider location + offer polling loops
  const riderLoops = riders.map(async (rider) => {
    const tokenHeader = { authorization: `Bearer ${rider.token}`, 'content-type': 'application/json' };
    while (running) {
      const pos = riderCoords.get(rider.id)!;
      const moved = {
        lat: pos.lat + (Math.random() - 0.5) * 0.0008,
        lng: pos.lng + (Math.random() - 0.5) * 0.0008,
      };
      riderCoords.set(rider.id, moved);

      const ping = await jsonRequest(`${args.baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: tokenHeader,
        body: JSON.stringify({ lat: moved.lat, lng: moved.lng, speed_kmh: 25 }),
      }).catch(() => ({ status: 0, body: {} }));
      if (ping.status === 429) rateLimitedCount += 1;

      const offersRes = await jsonRequest<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `${args.baseUrl}/api/riders/${rider.id}/offers`,
        { method: 'GET', headers: { authorization: `Bearer ${rider.token}` } },
      ).catch(() => ({ status: 0, body: { offers: [] } }));
      if (offersRes.status === 429) rateLimitedCount += 1;

      if (offersRes.status === 200 && Array.isArray(offersRes.body.offers)) {
        for (const offer of offersRes.body.offers) {
          const acc = await jsonRequest<{ assigned_rider_id?: string }>(
            `${args.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            { method: 'POST', headers: { authorization: `Bearer ${rider.token}` } },
          ).catch(() => ({ status: 0, body: {} }));

          if (acc.status === 429) {
            rateLimitedCount += 1;
            continue;
          }
          if (acc.status === 200) {
            const existing = orderAssignedTo.get(offer.order_id);
            if (existing && existing !== rider.id) {
              doubleAssignments += 1;
            } else if (!existing) {
              orderAssignedTo.set(offer.order_id, rider.id);
              assignedOrders += 1;
              const readyTs = orderReadyAt.get(offer.order_id);
              if (readyTs) assignmentLatenciesMs.push(Date.now() - readyTs);

              const nextLoad = (riderLoad.get(rider.id) ?? 0) + 1;
              riderLoad.set(rider.id, nextLoad);
              if (nextLoad > rider.capacity) capacityViolations += 1;

              // Quickly complete pickup -> delivery so capacity recycles during load run
              const picked = await jsonRequest(`${args.baseUrl}/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                headers: tokenHeader,
                body: JSON.stringify({ status: 'PICKED_UP' }),
              }).catch(() => ({ status: 0, body: {} }));
              if (picked.status === 200) {
                const delivered = await jsonRequest(`${args.baseUrl}/api/orders/${offer.order_id}/status`, {
                  method: 'POST',
                  headers: tokenHeader,
                  body: JSON.stringify({ status: 'DELIVERED' }),
                }).catch(() => ({ status: 0, body: {} }));
                if (delivered.status === 200) {
                  deliveredOrders += 1;
                  riderLoad.set(rider.id, Math.max(0, (riderLoad.get(rider.id) ?? 1) - 1));
                }
              }
            }
          }
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 1_500 + Math.random() * 500));
    }
  });

  // Schedule orders staggered over durationSec
  const intervalMs = args.orders > 0 ? Math.max(5, Math.floor((args.durationSec * 1_000) / args.orders)) : 0;
  const orderTasks = Array.from({ length: args.orders }, async (_, idx) => {
    await new Promise((resolve) => setTimeout(resolve, idx * intervalMs));
    const customer = customers[idx % customers.length]!;
    const restaurant = restaurants[idx % restaurants.length]!;
    const total = 15_000 + (idx % 5) * 5_000;

    try {
      const createRes = await jsonRequest<{ id: string }>(`${args.baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${customer.token}`,
          'content-type': 'application/json',
          'idempotency-key': `sim-${randomUUID()}`,
        },
        body: JSON.stringify({ restaurant_id: restaurant.id, total }),
      });
      if (createRes.status === 429) {
        rateLimitedCount += 1;
        return;
      }
      if (createRes.status !== 201) {
        errorsCount += 1;
        return;
      }
      createdOrders += 1;
      const orderId = createRes.body.id;

      const rawWebhook = JSON.stringify({
        id: `sim_evt_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: total },
      });
      const payRes = await jsonRequest(`${args.baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature': signWebhook(args.webhookSecret, rawWebhook),
        },
        body: rawWebhook,
      });
      if (payRes.status !== 200) {
        errorsCount += 1;
        return;
      }
      paidOrders += 1;

      const accRes = await jsonRequest(`${args.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${restaurant.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      if (accRes.status !== 200) {
        if (accRes.status === 429) rateLimitedCount += 1;
        else errorsCount += 1;
        return;
      }

      const readyRes = await jsonRequest(`${args.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${restaurant.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'READY' }),
      });
      if (readyRes.status !== 200) {
        if (readyRes.status === 429) rateLimitedCount += 1;
        else errorsCount += 1;
        return;
      }
      readyOrders += 1;
      orderReadyAt.set(orderId, Date.now());
    } catch {
      errorsCount += 1;
    }
  });

  await Promise.all(orderTasks);

  // Give dispatch & riders up to 15s to finish assigning/delivering tail orders
  const tailDeadline = Date.now() + 15_000;
  while (Date.now() < tailDeadline && deliveredOrders < readyOrders) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  running = false;
  await Promise.allSettled(riderLoops);

  assignmentLatenciesMs.sort((a, b) => a - b);
  const summary = {
    created_orders: createdOrders,
    paid_orders: paidOrders,
    ready_orders: readyOrders,
    assigned_orders: assignedOrders,
    delivered_orders: deliveredOrders,
    assignment_latency_ms: {
      p50: percentile(assignmentLatenciesMs, 50),
      p95: percentile(assignmentLatenciesMs, 95),
      p99: percentile(assignmentLatenciesMs, 99),
      max: assignmentLatenciesMs[assignmentLatenciesMs.length - 1] ?? 0,
    },
    double_assignments: doubleAssignments,
    capacity_violations: capacityViolations,
    rate_limited_count: rateLimitedCount,
    errors_count: errorsCount,
  };

  console.info('SIMULATOR_SUMMARY', JSON.stringify(summary, null, 2));

  if (doubleAssignments > 0 || capacityViolations > 0) {
    console.error('INVARIANT VIOLATION DETECTED');
    process.exitCode = 1;
  }
}

await main();
