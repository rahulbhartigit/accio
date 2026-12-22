import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db.js';
import { redis } from '../redis.js';

const livenessResponse = z.object({ status: z.literal('ok') });
const readinessResponse = z.object({
  status: z.literal('ready'),
  postgres: z.literal('up'),
  redis: z.literal('up'),
});

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', {
    schema: {
      tags: ['health'],
      summary: 'Liveness probe',
      response: { 200: livenessResponse },
    },
  }, async () => ({ status: 'ok' as const }));

  app.get('/ready', {
    schema: {
      tags: ['health'],
      summary: 'Dependency readiness probe',
      response: {
        200: readinessResponse,
        503: z.object({
          status: z.literal('not_ready'),
          postgres: z.enum(['up', 'down']),
          redis: z.enum(['up', 'down']),
        }),
      },
    },
  }, async (_request, reply) => {
    let postgres: 'up' | 'down' = 'up';
    let redisStatus: 'up' | 'down' = 'up';
    try {
      await db.query('SELECT 1');
    } catch {
      postgres = 'down';
    }
    try {
      await redis.ping();
    } catch {
      redisStatus = 'down';
    }
    if (postgres === 'down' || redisStatus === 'down') {
      return reply.code(503).send({ status: 'not_ready' as const, postgres, redis: redisStatus });
    }
    return { status: 'ready' as const, postgres, redis: redisStatus };
  });
}
