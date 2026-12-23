import type { FastifyInstance } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { askResponseSchema } from './schemas.js';
import { DELAY_REASONS } from '../../common/types.js';
import { askSupport, getDispatchMetrics, getOrderDelays } from './service.js';

const askBodySchema = z.object({
  order_id: z.string().uuid().optional(),
  question: z.string().trim().min(1).max(1_000),
});

const orderParamsSchema = z.object({
  id: z.string().uuid(),
});

export function registerSupportRoutes(app: FastifyInstance): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post('/api/support/ask', {
    preHandler: [authenticate, requireRoles('customer', 'admin')],
    config: {
      rateLimit: {
        max: config.RATE_LIMIT_SUPPORT_PER_MIN,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['support'],
      summary: 'Ask the grounded AI order support assistant',
      body: askBodySchema,
      response: { 200: askResponseSchema },
    },
  }, async (request) => {
    return askSupport(
      request.user!.sub,
      request.user!.role,
      request.body.question,
      request.body.order_id,
    );
  });

  typed.get('/api/admin/orders/:id/delays', {
    preHandler: [authenticate, requireRoles('admin')],
    schema: {
      tags: ['admin'],
      summary: 'Retrieve recorded delay classifications for an order',
      params: orderParamsSchema,
      response: { 200: z.object({
        order_id: z.string().uuid(),
        classifications: z.array(z.object({
          reason: z.enum(DELAY_REASONS), confidence: z.number().min(0).max(1),
          evidence: z.record(z.string(), z.unknown()), source: z.string(), created_at: z.string().datetime(),
        })),
      }) },
    },
  }, async (request) => {
    return getOrderDelays(request.params.id);
  });

  typed.get('/api/admin/metrics/dispatch', {
    preHandler: [authenticate, requireRoles('admin')],
    schema: {
      tags: ['admin'],
      summary: 'Retrieve dispatch health and invariant metrics',
      response: { 200: z.object({
        orders_by_status: z.record(z.string(), z.number().int().nonnegative()),
        active_offers: z.number().int().nonnegative(), online_riders: z.number().int().nonnegative(),
        escalated_orders: z.number().int().nonnegative(), over_capacity_riders: z.number().int().nonnegative(),
      }) },
    },
  }, async () => {
    return getDispatchMetrics();
  });
}
