import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { issueToken } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { withTransaction } from '../../common/db.js';
import { seedRiderLocation } from '../locations/service.js';

const evalActorsBodySchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().finite().min(-85.05112878).max(85.05112878),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(config.RIDER_DEFAULT_CAPACITY),
});

const evalActorsResponseSchema = z.object({
  riders: z.array(z.object({
    id: z.string().uuid(),
    token: z.string(),
    capacity: z.number().int(),
  })),
  restaurants: z.array(z.object({
    id: z.string().uuid(),
    token: z.string(),
  })),
  customers: z.array(z.object({
    id: z.string().uuid(),
    token: z.string(),
  })),
});

function scatterOffset(nearLat: number, nearLng: number, index: number, minKm = 0.1, maxKm = 0.5): { lat: number; lng: number } {
  const frac = (index * 0.61803398875) % 1;
  const distanceKm = minKm + frac * (maxKm - minKm);
  const angle = (index * 2.39996322973) % (Math.PI * 2);
  const dLat = (distanceKm * Math.cos(angle)) / 111.32;
  const cosLat = Math.max(0.1, Math.cos((nearLat * Math.PI) / 180));
  const dLng = (distanceKm * Math.sin(angle)) / (111.32 * cosLat);
  const lat = Math.max(-85.05112878, Math.min(85.05112878, nearLat + dLat));
  const lng = Math.max(-180, Math.min(180, nearLng + dLng));
  return { lat, lng };
}

export function registerEvalRoutes(app: FastifyInstance): void {
  if (!config.ENABLE_EVAL_ENDPOINTS) return;

  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post('/api/eval/actors', {
    config: {
      rateLimit: {
        max: 30, timeWindow: '1 minute',
        keyGenerator: (request) => 'seed:' + request.ip,
      },
    },
    schema: {
      tags: ['eval'],
      summary: 'Seed riders, restaurants, and customers for automated evaluation (flag-gated)',
      body: evalActorsBodySchema,
      response: { 201: evalActorsResponseSchema },
    },
  }, async (request, reply) => {
    const { riders: riderCount, restaurants: restaurantCount, customers: customerCount, near, rider_capacity } = request.body;
    const dummyHash = `scrypt$${randomBytes(16).toString('hex')}$${randomBytes(64).toString('hex')}`;

    const riders: Array<{ id: string; lat: number; lng: number; capacity: number }> = [];
    const restaurants: Array<{ id: string; lat: number; lng: number }> = [];
    const customers: Array<{ id: string; lat: number; lng: number }> = [];

    await withTransaction(async (client) => {
      for (let i = 0; i < riderCount; i += 1) {
        const id = randomUUID();
        const coords = scatterOffset(near.lat, near.lng, i + 1, 0.1, 0.5);
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
           VALUES ($1, $2, $3, $4, 'rider', $5, $6)`,
          [id, `eval-rider-${id}@tomato.local`, dummyHash, `Eval Rider ${i + 1}`, coords.lat, coords.lng],
        );
        await client.query(
          `INSERT INTO riders (id, capacity, active_load, last_lat, last_lng, last_seen_at, is_online)
           VALUES ($1, $2, 0, $3, $4, NOW(), TRUE)`,
          [id, rider_capacity, coords.lat, coords.lng],
        );
        riders.push({ id, lat: coords.lat, lng: coords.lng, capacity: rider_capacity });
      }

      for (let i = 0; i < restaurantCount; i += 1) {
        const id = randomUUID();
        const coords = scatterOffset(near.lat, near.lng, i + 1, 0.05, 0.35);
        const name = `Eval Restaurant ${i + 1}`;
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
           VALUES ($1, $2, $3, $4, 'restaurant', $5, $6)`,
          [id, `eval-rest-${id}@tomato.local`, dummyHash, name, coords.lat, coords.lng],
        );
        await client.query(
          `INSERT INTO restaurants (id, name, lat, lng, prep_eta_minutes, is_open)
           VALUES ($1, $2, $3, $4, $5, TRUE)`,
          [id, name, coords.lat, coords.lng, config.RESTAURANT_PREP_ETA_MIN],
        );
        restaurants.push({ id, lat: coords.lat, lng: coords.lng });
      }

      for (let i = 0; i < customerCount; i += 1) {
        const id = randomUUID();
        const coords = scatterOffset(near.lat, near.lng, i + 1, 0.2, 1.2);
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
           VALUES ($1, $2, $3, $4, 'customer', $5, $6)`,
          [id, `eval-cust-${id}@tomato.local`, dummyHash, `Eval Customer ${i + 1}`, coords.lat, coords.lng],
        );
        customers.push({ id, lat: coords.lat, lng: coords.lng });
      }
    });

    const nowMs = Date.now();
    await Promise.all(riders.map((rider) => seedRiderLocation(rider.id, rider.lat, rider.lng, nowMs)));

    const [riderOut, restaurantOut, customerOut] = await Promise.all([
      Promise.all(riders.map(async (r) => ({ id: r.id, token: await issueToken({ id: r.id, role: 'rider' }), capacity: r.capacity }))),
      Promise.all(restaurants.map(async (r) => ({ id: r.id, token: await issueToken({ id: r.id, role: 'restaurant' }) }))),
      Promise.all(customers.map(async (c) => ({ id: c.id, token: await issueToken({ id: c.id, role: 'customer' }) }))),
    ]);

    return reply.code(201).send({
      riders: riderOut,
      restaurants: restaurantOut,
      customers: customerOut,
    });
  });
}
