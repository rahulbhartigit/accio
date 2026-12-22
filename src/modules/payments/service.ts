import { createHash } from 'node:crypto';
import { withTransaction } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { OrderStatus, PaymentStatus } from '../../common/types.js';
import { publishTrackingEvent } from '../tracking/publisher.js';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export interface WebhookResult {
  received: true;
  status: 'applied' | 'duplicate' | 'ignored';
}

export async function processPaymentWebhook(
  payload: PaymentWebhookPayload,
  rawBody: Buffer,
): Promise<WebhookResult> {
  const payloadHash = createHash('sha256').update(rawBody).digest('hex');

  const outcome = await withTransaction(async (tx) => {
    if (payload.type !== 'payment.succeeded') {
      const inserted = await tx.query(
        `INSERT INTO payment_events (event_id, event_type, order_id, amount, payload_hash, processing_result)
         VALUES ($1, $2, $3, $4, $5, 'IGNORED_TYPE')
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [payload.id, payload.type, payload.data.order_id, payload.data.amount, payloadHash],
      );
      return {
        status: (inserted.rowCount ?? 0) === 0 ? ('duplicate' as const) : ('ignored' as const),
        emitPayment: false,
      };
    }

    // Lock order FIRST (global lock order: orders -> riders -> offers)
    const orderRes = await tx.query<{
      id: string;
      status: OrderStatus;
      payment_status: PaymentStatus;
      total: number;
    }>(
      'SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE',
      [payload.data.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found for payment webhook');
    }

    // Validate amount BEFORE consuming event_id so corrected retries are not poisoned
    if (payload.data.amount !== order.total) {
      throw new AppError(
        400,
        'PAYMENT_AMOUNT_MISMATCH',
        'Payment amount does not match order total',
        { expected: order.total, received: payload.data.amount },
      );
    }

    const insertedEvent = await tx.query(
      `INSERT INTO payment_events (event_id, event_type, order_id, amount, payload_hash, processing_result)
       VALUES ($1, $2, $3, $4, $5, 'PENDING')
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [payload.id, payload.type, payload.data.order_id, payload.data.amount, payloadHash],
    );
    if ((insertedEvent.rowCount ?? 0) === 0) {
      return { status: 'duplicate' as const, emitPayment: false };
    }

    if (order.status === 'CANCELLED') {
      await tx.query(
        `UPDATE payment_events SET processing_result = 'IGNORED_ORDER_CANCELLED' WHERE event_id = $1`,
        [payload.id],
      );
      if (order.payment_status !== 'REFUNDED') {
        await tx.query(
          `UPDATE payments SET status = 'REFUNDED', provider_event_id = COALESCE(provider_event_id, $2),
           paid_at = COALESCE(paid_at, NOW()), updated_at = NOW() WHERE order_id = $1`,
          [order.id, payload.id],
        );
        await tx.query(
          `UPDATE orders SET payment_status = 'REFUNDED', paid_at = COALESCE(paid_at, NOW()),
           version = version + 1, updated_at = NOW() WHERE id = $1`,
          [order.id],
        );
      }
      return { status: 'ignored' as const, emitPayment: false };
    }

    if (order.payment_status === 'SUCCEEDED') {
      await tx.query(
        `UPDATE payment_events SET processing_result = 'IGNORED_ALREADY_PAID' WHERE event_id = $1`,
        [payload.id],
      );
      return { status: 'duplicate' as const, emitPayment: false };
    }

    await tx.query(
      `UPDATE payments
       SET status = 'SUCCEEDED', provider_event_id = $2, paid_at = NOW(), updated_at = NOW()
       WHERE order_id = $1`,
      [order.id, payload.id],
    );
    await tx.query(
      `UPDATE orders
       SET payment_status = 'SUCCEEDED', paid_at = NOW(), version = version + 1, updated_at = NOW()
       WHERE id = $1`,
      [order.id],
    );
    await tx.query(
      `UPDATE payment_events SET processing_result = 'APPLIED' WHERE event_id = $1`,
      [payload.id],
    );

    return { status: 'applied' as const, emitPayment: true, orderId: order.id, amount: payload.data.amount };
  });

  if (outcome.emitPayment && outcome.orderId) {
    await publishTrackingEvent(outcome.orderId, 'payment', {
      order_id: outcome.orderId,
      payment_status: 'SUCCEEDED',
      amount: outcome.amount,
      ts: new Date().toISOString(),
    });
  }

  return { received: true, status: outcome.status };
}
