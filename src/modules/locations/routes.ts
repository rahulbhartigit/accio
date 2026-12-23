import { gpsKey } from '../operations/health.js';
import { redis } from '../../common/redis.js';
import type { FastifyInstance } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { recordRiderLocation } from './service.js';

const paramsSchema = z.object({
  id: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().finite().min(-85.05112878).max(85.05112878),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(200).optional(),
  sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  accuracy_m: z.number().finite().nonnegative().max(config.GPS_MAX_ACCURACY_M).optional(),
  timestamp: z.union([z.string().datetime({ offset: true }), z.number().finite()]).optional(),
});

const locationResponseSchema = z.object({
  rider_id: z.string().uuid(),
  status: z.literal('OK'),
  online: z.literal(true),
  active_orders_updated: z.number().int().nonnegative(),
});

function parseTimestampMs(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') {
    return raw < 1e12 ? raw * 1_000 : raw;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function registerLocationRoutes(app: FastifyInstance): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post('/api/riders/:id/location', {
    preHandler: [authenticate],
    onResponse: async (_request,reply) => {
      if (reply.statusCode !== 200 && reply.statusCode !== 400) return;
      await redis.hincrby(gpsKey(),reply.statusCode === 200 ? 'accepted' : 'rejected',1)
        .catch(error => app.log.warn({err:error},'GPS counter unavailable'));
    },
    config: {
      rateLimit: {
        max: config.RATE_LIMIT_LOCATION_PER_MIN,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['locations'],
      summary: 'Ingest a rider GPS ping into Redis GEO and fan out live SSE updates',
      params: paramsSchema,
      body: locationBodySchema,
      response: { 200: locationResponseSchema },
    },
  }, async (request) => {
    const user = request.user!;
    const riderId = request.params.id;
    if (user.role !== 'admin' && !(user.role === 'rider' && user.sub === riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
    }

    return recordRiderLocation(riderId, {
      lat: request.body.lat,
      lng: request.body.lng,
      heading: request.body.heading,
      speed_kmh: request.body.speed_kmh,
      sequence: request.body.sequence,
      accuracyM: request.body.accuracy_m,
      timestampMs: parseTimestampMs(request.body.timestamp),
    });
  });
}
