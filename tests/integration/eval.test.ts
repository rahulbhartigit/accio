import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { db } from '../../src/common/db.js';
import { findNearestOnlineRiders } from '../../src/modules/locations/service.js';
import { pruneSpatial } from '../../src/modules/locations/spatial.js';

describe('Eval actor hook (ENABLE_EVAL_ENDPOINTS flag)', () => {
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      await pruneSpatial(createdUserIds, Number.MAX_SAFE_INTEGER);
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
      const { paths } = (await app.inject('/docs/json')).json();
      for (const [method, path] of [
        ['post', '/api/eval/actors'],
        ['post', '/api/orders'],
        ['post', '/api/orders/{id}/status'],
        ['get', '/api/orders/{id}'],
        ['get', '/api/orders/{id}/track'],
        ['post', '/api/riders/{id}/location'],
        ['get', '/api/riders/{id}/offers'],
        ['post', '/api/riders/{id}/offers/{offerId}/accept'],
        ['post', '/api/payments/webhook'],
        ['post', '/api/support/ask'],
      ] as const) {
        expect(paths[path]?.[method], method + ' ' + path).toBeDefined();
      }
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
      createdUserIds.push(...[...body.riders, ...body.restaurants, ...body.customers].map(a => a.id));
      expect(Object.keys(body).sort()).toEqual(['customers','restaurants','riders']);
      const nearby = await findNearestOnlineRiders(28.6139, 77.2090, 1, null);
      expect(nearby.map(r => r.riderId)).toEqual(expect.arrayContaining(body.riders.map(r => r.id)));
      expect(body.riders).toHaveLength(2);
      expect(body.restaurants).toHaveLength(1);
      expect(body.customers).toHaveLength(1);

      for (const r of body.riders) {
        const inbox = await app.inject({ method: 'GET', url: '/api/riders/' + r.id + '/offers',
          headers: { authorization: 'Bearer ' + r.token } });
        expect(inbox.statusCode).toBe(200);
        expect(inbox.json()).toEqual({ offers: [] });
        expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
        expect(r.capacity).toBe(3);
      }
      for (const rest of body.restaurants) {
        expect(Object.keys(rest).sort()).toEqual(['id', 'token']);
      }
      for (const cust of body.customers) {
        expect(Object.keys(cust).sort()).toEqual(['id', 'token']);
      }
    } finally {
      process.env.ENABLE_EVAL_ENDPOINTS = 'false';
      await app.close();
    }
  });

  it('rejects unindexable seed coordinates and bounds anonymous actor creation per IP', async () => {
    vi.resetModules();
    vi.stubEnv('ENABLE_EVAL_ENDPOINTS','true');
    vi.stubEnv('RATE_LIMIT_ENABLED','true');
    try {
      const { buildApp } = await import('../../src/app.js');
      const app = await buildApp();
      try {
        const source = '2001:db8::' + crypto.randomUUID().slice(0,4);
        const seed = (lat: number, ip=source) => app.inject({
          method:'POST', url:'/api/eval/actors', remoteAddress:ip, payload:{near:{lat,lng:0}},
        });
        expect((await seed(90,'192.0.2.90')).statusCode).toBe(400);
        for (let i=0;i<30;i++) expect((await seed(0)).statusCode).toBe(201);
        const limited = await seed(0);
        expect(limited.statusCode).toBe(429);
        expect(limited.headers['retry-after']).toBeDefined();
        expect((await seed(0,'192.0.2.91')).statusCode).toBe(201);
      } finally { await app.close(); }
    } finally { vi.unstubAllEnvs(); }
  });
});
