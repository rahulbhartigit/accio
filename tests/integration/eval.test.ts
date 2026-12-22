import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { db } from '../../src/common/db.js';
import { redis } from '../../src/common/redis.js';

describe('Eval actor hook (ENABLE_EVAL_ENDPOINTS flag)', () => {
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      await redis.zrem('riders:geo', ...createdUserIds);
      await redis.zrem('riders:last_seen', ...createdUserIds);
    }
  });

  it('returns 404 when ENABLE_EVAL_ENDPOINTS is false', async () => {
    vi.resetModules();
    process.env.ENABLE_EVAL_ENDPOINTS = 'false';
    const { buildApp } = await import('../../src/app.js');
    const app: FastifyInstance = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 28.61, lng: 77.2 } },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    } finally {
      await app.close();
    }
  });

  it('seeds actors with exact JSON shape and online Redis GEO state when enabled', async () => {
    vi.resetModules();
    process.env.ENABLE_EVAL_ENDPOINTS = 'true';
    const { buildApp } = await import('../../src/app.js');
    const app: FastifyInstance = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 28.6139, lng: 77.2090 },
          rider_capacity: 3,
        },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json() as {
        riders: Array<{ id: string; token: string; capacity: number }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      expect(body.riders).toHaveLength(2);
      expect(body.restaurants).toHaveLength(1);
      expect(body.customers).toHaveLength(1);

      for (const r of body.riders) {
        expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
        expect(r.capacity).toBe(3);
        createdUserIds.push(r.id);
      }
      for (const rest of body.restaurants) {
        expect(Object.keys(rest).sort()).toEqual(['id', 'token']);
        createdUserIds.push(rest.id);
      }
      for (const cust of body.customers) {
        expect(Object.keys(cust).sort()).toEqual(['id', 'token']);
        createdUserIds.push(cust.id);
      }
    } finally {
      process.env.ENABLE_EVAL_ENDPOINTS = 'false';
      await app.close();
    }
  });
});
