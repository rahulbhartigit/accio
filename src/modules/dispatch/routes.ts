import { registerOfferStream } from './inbox.js';
import { db } from '../../common/db.js';
import type { FastifyInstance } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { acceptOffer, declineOffer, getRiderActiveOffers } from './service.js';

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

// EXACT test-hook contract: only offer_id and order_id
const riderOffersResponseSchema = z.object({
  offers: z.array(z.object({
    offer_id: z.string().uuid(),
    order_id: z.string().uuid(),
  })),
});

const acceptResponseSchema = z.object({
  offer_id: z.string().uuid(),
  order_id: z.string().uuid(),
  status: z.literal('ACCEPTED'),
  assigned_rider_id: z.string().uuid(),
});

const declineResponseSchema = z.object({
  offer_id: z.string().uuid(),
  order_id: z.string().uuid(),
  status: z.literal('DECLINED'),
});

export function registerDispatchRoutes(app: FastifyInstance): void {
  registerOfferStream(app);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get('/api/admin/delivery-alerts', {
    preHandler: [authenticate, requireRoles('admin')],
    schema: {
      tags: ['dispatch'],
      summary: 'List open rider dropouts after pickup',
      response: { 200: z.object({ alerts: z.array(z.object({
        order_id: z.string().uuid(), rider_id: z.string().uuid(), opened_at: z.string(),
      })) }) },
    },
  }, async () => {
    const result = await db.query(`SELECT order_id,rider_id,opened_at FROM delivery_alerts
      WHERE resolved_at IS NULL ORDER BY opened_at`);
    return { alerts: result.rows.map(row => ({ ...row, opened_at: row.opened_at.toISOString() })) };
  });

  typed.get('/api/riders/:id/offers', {
    preHandler: [authenticate],
    schema: {
      tags: ['dispatch'],
      summary: 'List active pending offers for a rider',
      params: riderParamsSchema,
      response: { 200: riderOffersResponseSchema },
    },
  }, async (request) => {
    const user = request.user!;
    const riderId = request.params.id;
    if (user.role !== 'admin' && !(user.role === 'rider' && user.sub === riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view your own offers');
    }
    return getRiderActiveOffers(riderId);
  });

  typed.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: [authenticate, requireRoles('rider')],
    schema: {
      tags: ['dispatch'],
      summary: 'Accept a dispatch offer atomically before it expires',
      params: offerParamsSchema,
      response: { 200: acceptResponseSchema },
    },
  }, async (request) => {
    const user = request.user!;
    if (user.sub !== request.params.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only accept your own offers');
    }
    return acceptOffer(request.params.id, request.params.offerId);
  });

  typed.post('/api/riders/:id/offers/:offerId/decline', {
    preHandler: [authenticate, requireRoles('rider')],
    schema: {
      tags: ['dispatch'],
      summary: 'Decline a dispatch offer and trigger immediate reassignment',
      params: offerParamsSchema,
      response: { 200: declineResponseSchema },
    },
  }, async (request) => {
    const user = request.user!;
    if (user.sub !== request.params.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only decline your own offers');
    }
    return declineOffer(request.params.id, request.params.offerId);
  });
}
