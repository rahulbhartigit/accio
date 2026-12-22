import type { FastifyInstance } from 'fastify';
import { config } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { z } from 'zod';
import { processPaymentWebhook } from './service.js';
import { verifyWebhookSignature } from './signature.js';

export const webhookBodySchema = z.object({
  id: z.string().trim().min(1).max(256),
  type: z.string().trim().min(1).max(128),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().int().min(0),
  }),
});

export async function registerPaymentRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (scope) => {
    // Capture untouched raw bytes BEFORE JSON parsing for exact HMAC-SHA256 verification
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    scope.post('/api/payments/webhook', {
      config: { rateLimit: false },
      schema: {
        tags: ['payments'],
        response: { 200: z.object({
          received: z.literal(true), status: z.enum(['applied', 'duplicate', 'ignored']),
        }) },
        summary: 'Verify HMAC-SHA256 payment webhook and mark order paid idempotently',
      },
    }, async (request) => {
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(typeof request.body === 'string' ? request.body : '', 'utf8');

      const sigHeader = request.headers['x-signature'];
      verifyWebhookSignature({
        header: typeof sigHeader === 'string' ? sigHeader : undefined,
        rawBody,
        secret: config.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: config.WEBHOOK_TOLERANCE_SECONDS,
      });

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid JSON body');
      }

      const validated = webhookBodySchema.safeParse(parsedJson);
      if (!validated.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Webhook payload validation failed', {
          issues: validated.error.issues,
        });
      }

      return processPaymentWebhook(validated.data, rawBody);
    });
  });
}
