import type { FastifyInstance } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { DELAY_REASONS } from '../../common/types.js';
import { askSupport, getDispatchMetrics, getOrderDelays } from './service.js';

const askBodySchema = z.object({
  order_id: z.string().uuid().optional(),
  question: z.string().trim().min(1).max(1_000),
});

const askResponseSchema = z.object({
  order_id: z.string().uuid().nullable(),
  answer: z.string(),
  grounded_data: z.record(z.unknown()),
  tools_used: z.array(z.string()),
  delay_reason: z.enum(DELAY_REASONS),
  mode: z.enum(['bedrock', 'gemini', 'fallback']),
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
    },
  }, async (request) => {
    return getOrderDelays(request.params.id);
  });

  typed.get('/api/admin/metrics/dispatch', {
    preHandler: [authenticate, requireRoles('admin')],
    schema: {
      tags: ['admin'],
      summary: 'Retrieve dispatch health and invariant metrics',
    },
  }, async () => {
    return getDispatchMetrics();
  });
}
