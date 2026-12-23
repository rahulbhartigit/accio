import type { FastifyInstance } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { DISPATCH_STATES, ORDER_STATUSES, PAYMENT_STATUSES } from '../../common/types.js';
import { createOrder, getOrderById, transitionOrderStatus } from './service.js';

const orderItemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(100),
  unit_price: z.number().int().min(0),
});

const createOrderBodySchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).max(100).optional(),
  total: z.number().int().min(0).optional(),
  currency: z.string().trim().min(3).max(8).optional(),
  dropoff: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }).optional(),
}).refine((body) => (body.items && body.items.length > 0) || body.total !== undefined, {
  message: 'Either items or total must be provided',
});

const orderParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateStatusBodySchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().max(500).optional(),
});

export const canonicalOrderResponseSchema = z.object({
  incentive_points: z.number().int().nonnegative().optional(),
  id: z.string().uuid(),
  status: z.enum(ORDER_STATUSES),
  total: z.number().int().nonnegative(),
  currency: z.string(),
  payment_status: z.enum(PAYMENT_STATUSES),
  dispatch_state: z.enum(DISPATCH_STATES),
  customer_id: z.string().uuid(),
  restaurant_id: z.string().uuid(),
  assigned_rider_id: z.string().uuid().nullable(),
  pickup: z.object({ lat: z.number(), lng: z.number() }),
  dropoff: z.object({ lat: z.number(), lng: z.number() }),
  eta_minutes: z.number().nullable(),
  items: z.array(orderItemSchema),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});

export function registerOrderRoutes(app: FastifyInstance): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post('/api/orders', {
    preHandler: [authenticate, requireRoles('customer')],
    schema: {
      tags: ['orders'],
      summary: 'Create a new order idempotently (requires Idempotency-Key header)',
      body: createOrderBodySchema,
      response: { 201: canonicalOrderResponseSchema },
    },
  }, async (request, reply) => {
    const rawKey = request.headers['idempotency-key'];
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'A non-empty Idempotency-Key header (max 128 chars) is required');
    }

    const result = await createOrder(request.user!.sub, idempotencyKey, request.body);
    if (result.replayed) {
      reply.header('idempotency-replayed', 'true');
    }
    return reply.code(result.statusCode).send(result.order);
  });

  typed.get('/api/orders/:id', {
    preHandler: [authenticate],
    schema: {
      tags: ['orders'],
      summary: 'Fetch canonical order details',
      params: orderParamsSchema,
      response: { 200: canonicalOrderResponseSchema },
    },
  }, async (request) => {
    return getOrderById(request.params.id, request.user!.sub, request.user!.role);
  });

  typed.post('/api/orders/:id/status', {
    preHandler: [authenticate],
    schema: {
      tags: ['orders'],
      summary: 'Transition an order through the strict state machine',
      params: orderParamsSchema,
      body: updateStatusBodySchema,
      response: { 200: canonicalOrderResponseSchema },
    },
  }, async (request) => {
    return transitionOrderStatus(
      request.params.id,
      request.body.status,
      request.user!.sub,
      request.user!.role,
      request.body.reason,
    );
  });
}
