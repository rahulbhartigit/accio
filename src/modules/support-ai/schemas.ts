import { z } from 'zod';
import { DELAY_REASONS, DISPATCH_STATES, ORDER_STATUSES, PAYMENT_STATUSES } from '../../common/types.js';

export const askResponseSchema = z.object({
  order_id: z.string().uuid().nullable(),
  answer: z.string(),
  grounded_data: z.discriminatedUnion('found', [
    z.object({ found: z.literal(false) }),
    z.object({
      found: z.literal(true), status: z.enum(ORDER_STATUSES), payment_status: z.enum(PAYMENT_STATUSES),
      dispatch_state: z.enum(DISPATCH_STATES), eta_minutes: z.number().nullable(), rider_online: z.boolean().nullable(),
      expired_offers_count: z.number().int().nonnegative(), delay_reason: z.enum(DELAY_REASONS),
    }),
  ]),
  tools_used: z.array(z.string()),
  delay_reason: z.enum(DELAY_REASONS),
  mode: z.enum(['bedrock', 'gemini', 'fallback']),
});

export type SupportAskResponse = z.infer<typeof askResponseSchema>;
