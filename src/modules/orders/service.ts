import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Role } from '../../common/auth.js';
import { db, withTransaction } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DispatchState, OrderStatus, PaymentStatus } from '../../common/types.js';
import { removeRiderActiveOrder } from '../locations/service.js';
import { notifyCommitted, stageEvent } from '../tracking/outbox.js';
import { validateTransition } from './state-machine.js';

export interface OrderItemInput {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items?: OrderItemInput[] | undefined;
  total?: number | undefined;
  currency?: string | undefined;
  dropoff?: { lat: number; lng: number } | undefined;
}

export interface CanonicalOrder {
  incentive_points?: number;
  id: string;
  status: OrderStatus;
  total: number;
  currency: string;
  payment_status: PaymentStatus;
  dispatch_state: DispatchState;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  eta_minutes: number | null;
  items: OrderItemInput[];
  version: number;
  created_at: string;
  updated_at: string;
}

interface OrderRow {
  incentive_points: number;
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_state: DispatchState;
  total: number;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_minutes: number | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) sorted[key] = canonicalizeValue(val);
    }
    return sorted;
  }
  return value;
}

export function hashOrderRequest(body: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(body));
  return createHash('sha256').update(canonicalJson).digest('hex');
}

function toCanonicalOrder(row: OrderRow, items: OrderItemInput[]): CanonicalOrder {
  return {
    ...(row.status === 'READY' && row.incentive_points > 0 ? { incentive_points: row.incentive_points } : {}),
    id: row.id,
    status: row.status,
    total: row.total,
    currency: row.currency,
    payment_status: row.payment_status,
    dispatch_state: row.dispatch_state,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    eta_minutes: row.eta_minutes,
    items,
    version: row.version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

async function fetchOrderItems(client: Pick<PoolClient, 'query'>, orderId: string): Promise<OrderItemInput[]> {
  const { rows } = await client.query<OrderItemInput>(
    'SELECT name, quantity, unit_price FROM order_items WHERE order_id = $1 ORDER BY id ASC',
    [orderId],
  );
  return rows;
}

export async function pruneExpiredIdempotencyKeys(): Promise<number> {
  const deleted = await db.query(
    `WITH expired AS (
       SELECT actor_id, idempotency_key FROM idempotency_keys
       WHERE expires_at <= NOW() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
     )
     DELETE FROM idempotency_keys k USING expired e
     WHERE k.actor_id = e.actor_id AND k.idempotency_key = e.idempotency_key`,
  );
  return deleted.rowCount ?? 0;
}

export async function createOrder(
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ statusCode: 201; order: CanonicalOrder; replayed: boolean }> {
  const items = input.items ?? [];
  let computedTotal: number;
  if (items.length > 0) {
    const sum = items.reduce((acc, item) => acc + item.quantity * item.unit_price, 0);
    if (input.total !== undefined && input.total !== sum) {
      throw new AppError(400, 'VALIDATION_ERROR', 'total must equal sum of item quantities * unit_price', {
        provided_total: input.total,
        computed_total: sum,
      });
    }
    computedTotal = sum;
  } else if (input.total !== undefined) {
    computedTotal = input.total;
  } else {
    throw new AppError(400, 'VALIDATION_ERROR', 'Either items or total must be provided');
  }

  const requestHash = hashOrderRequest(input);
  const currency = input.currency ?? 'INR';

  const result = await withTransaction(async (tx) => {
    // The unique row lock serializes renewal as well as first use. An
    // unexpired conflict stays locked for the replay check below.
    const claimedKey = await tx.query<{ actor_id: string }>(
      `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (actor_id, idempotency_key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, order_id = NULL,
             response_status = NULL, response_body = NULL,
             created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
         WHERE idempotency_keys.expires_at <= clock_timestamp()
       RETURNING actor_id`,
      [customerId, idempotencyKey, requestHash],
    );

    if (claimedKey.rowCount === 0) {
      // Concurrent or repeated request — lock row until creator commits
      const existing = await tx.query<{
        request_hash: string;
        response_status: number | null;
        response_body: CanonicalOrder | null;
      }>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE actor_id = $1 AND idempotency_key = $2
         FOR UPDATE`,
        [customerId, idempotencyKey],
      );
      const keyRow = existing.rows[0];
      if (!keyRow) {
        throw new Error('Idempotency key vanished during transaction');
      }
      if (keyRow.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      if (!keyRow.response_body || keyRow.response_status === null) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Previous idempotent request did not complete cleanly');
      }
      return {
        statusCode: 201 as const,
        order: keyRow.response_body,
        replayed: true,
      };
    }

    const restRes = await tx.query<{ id: string; lat: number; lng: number; is_open: boolean }>(
      'SELECT id, lat, lng, is_open FROM restaurants WHERE id = $1',
      [input.restaurant_id],
    );
    const restaurant = restRes.rows[0];
    if (!restaurant) {
      throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');
    }

    let dropoffLat = input.dropoff?.lat;
    let dropoffLng = input.dropoff?.lng;
    if (dropoffLat === undefined || dropoffLng === undefined) {
      const custRes = await tx.query<{ default_lat: number | null; default_lng: number | null }>(
        'SELECT default_lat, default_lng FROM users WHERE id = $1',
        [customerId],
      );
      const customer = custRes.rows[0];
      dropoffLat = customer?.default_lat ?? restaurant.lat + 0.008;
      dropoffLng = customer?.default_lng ?? restaurant.lng + 0.008;
    }

    const orderInsert = await tx.query<OrderRow>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status, dispatch_state,
         total, currency, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       )
       VALUES ($1, $2, 'PLACED', 'PENDING', 'IDLE', $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [customerId, restaurant.id, computedTotal, currency, restaurant.lat, restaurant.lng, dropoffLat, dropoffLng],
    );
    const orderRow = orderInsert.rows[0]!;

    for (const item of items) {
      await tx.query(
        'INSERT INTO order_items (order_id, name, quantity, unit_price) VALUES ($1, $2, $3, $4)',
        [orderRow.id, item.name, item.quantity, item.unit_price],
      );
    }

    await tx.query(
      `INSERT INTO payments (order_id, amount, status) VALUES ($1, $2, 'PENDING')`,
      [orderRow.id, computedTotal],
    );

    await tx.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role)
       VALUES ($1, NULL, 'PLACED', $2, 'customer')`,
      [orderRow.id, customerId],
    );

    const canonical = toCanonicalOrder(orderRow, items);
    await tx.query(
      `UPDATE idempotency_keys
       SET order_id = $3, response_status = 201, response_body = $4::jsonb
       WHERE actor_id = $1 AND idempotency_key = $2`,
      [customerId, idempotencyKey, orderRow.id, JSON.stringify(canonical)],
    );

    await stageEvent(tx, orderRow.id, 'status', {
      from_status: null, status: 'PLACED', dispatch_state: 'IDLE', rider_id: null, eta_minutes: null,
    });
    return { statusCode: 201 as const, order: canonical, replayed: false };
  });

  if (!result.replayed) await notifyCommitted(result.order.id);
  return result;
}

export async function getOrderById(
  orderId: string,
  actorId: string,
  actorRole: Role,
): Promise<CanonicalOrder> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const row = rows[0];
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }

  let authorized = actorRole === 'admin'
    || (actorRole === 'customer' && row.customer_id === actorId)
    || (actorRole === 'restaurant' && row.restaurant_id === actorId)
    || (actorRole === 'rider' && row.assigned_rider_id === actorId);

  if (!authorized && actorRole === 'rider') {
    const offered = await db.query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2
       AND status = 'CREATED' AND expires_at > clock_timestamp() LIMIT 1`,
      [orderId, actorId],
    );
    authorized = (offered.rowCount ?? 0) > 0;
  }

  if (!authorized) {
    throw new AppError(403, 'FORBIDDEN', 'You are not allowed to view this order');
  }

  const items = await fetchOrderItems(db, orderId);
  return toCanonicalOrder(row, items);
}

export async function transitionOrderStatus(
  orderId: string,
  toStatus: OrderStatus,
  actorId: string,
  actorRole: Role,
  reason?: string,
): Promise<CanonicalOrder> {
  const maxRetries = 2;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const outcome = await withTransaction(async (tx) => {
      // STRICT GLOBAL LOCK ORDER: orders -> riders (sorted UUID) -> offers
      const lockedOrderRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId],
      );
      const order = lockedOrderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }

      validateTransition({
        from: order.status,
        to: toStatus,
        paymentStatus: order.payment_status,
        assignedRiderId: order.assigned_rider_id,
        customerId: order.customer_id,
        restaurantId: order.restaurant_id,
        actorId,
        actorRole,
      });

      const ridersToDecrement = new Set<string>();
      const offerIdsToCancel: string[] = [];
      const cancelledRiders = new Map<string,string>();

      if (toStatus === 'DELIVERED' || toStatus === 'CANCELLED') {
        // Discover candidate rider IDs without locking offers first
        const pendingOffers = await tx.query<{ id: string; rider_id: string }>(
          `SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'CREATED'`,
          [orderId],
        );
        const riderIdsSet = new Set<string>();
        if (order.assigned_rider_id) riderIdsSet.add(order.assigned_rider_id);
        if (toStatus === 'CANCELLED') {
          for (const offer of pendingOffers.rows) riderIdsSet.add(offer.rider_id);
        }

        // Lock riders in ascending UUID order
        const sortedRiderIds = [...riderIdsSet].sort();
        for (const riderId of sortedRiderIds) {
          await tx.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
        }

        // Now lock active offers if cancelling
        if (toStatus === 'CANCELLED') {
          const lockedOffers = await tx.query<{ id: string; rider_id: string }>(
            `SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'CREATED' FOR UPDATE`,
            [orderId],
          );
          for (const offer of lockedOffers.rows) {
            if (!riderIdsSet.has(offer.rider_id)) {
              // Concurrent offer appeared before lock — retry transaction to keep strict lock order
              return { retry: true as const };
            }
            offerIdsToCancel.push(offer.id);
            cancelledRiders.set(offer.id,offer.rider_id);
            ridersToDecrement.add(offer.rider_id);
          }
        }

        if (order.assigned_rider_id) {
          ridersToDecrement.add(order.assigned_rider_id);
        }

        if (offerIdsToCancel.length > 0) {
          await tx.query(
            `UPDATE offers SET status = 'CANCELLED', responded_at = NOW() WHERE id = ANY($1::uuid[])`,
            [offerIdsToCancel],
          );
        }

        for (const riderId of [...ridersToDecrement].sort()) {
          await tx.query(
            `UPDATE riders SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
            [riderId],
          );
        }
      }

      const updates: string[] = ['status = $2::order_status', 'version = version + 1', 'updated_at = NOW()'];
      const params: unknown[] = [orderId, toStatus];

      if (toStatus === 'ACCEPTED') {
        updates.push('accepted_at = NOW()');
      } else if (toStatus === 'READY') {
        updates.push("dispatch_state = 'SEARCHING'", 'ready_at = NOW()');
      } else if (toStatus === 'PICKED_UP') {
        updates.push('picked_up_at = NOW()');
      } else if (toStatus === 'DELIVERED') {
        updates.push('delivered_at = NOW()', 'eta_minutes = 0');
      } else if (toStatus === 'CANCELLED') {
        updates.push(
          "dispatch_state = 'IDLE'",
          'next_dispatch_at = NULL',
          'eta_minutes = NULL',
          'cancelled_at = NOW()',
          `cancelled_by = $${params.length + 1}::uuid`,
          `cancelled_reason = $${params.length + 2}`,
        );
        params.push(actorId, reason ?? null);
        if (order.payment_status === 'SUCCEEDED') {
          updates.push("payment_status = 'REFUNDED'");
          await tx.query(
            `UPDATE payments SET status = 'REFUNDED', updated_at = NOW() WHERE order_id = $1`,
            [orderId],
          );
        }
      }

      const updatedRes = await tx.query<OrderRow>(
        `UPDATE orders SET ${updates.join(', ')} WHERE id = $1 RETURNING *`,
        params,
      );
      const updated = updatedRes.rows[0]!;
      if (toStatus === 'DELIVERED' || toStatus === 'CANCELLED') {
        await tx.query('UPDATE delivery_alerts SET resolved_at=now() WHERE order_id=$1 AND resolved_at IS NULL', [orderId]);
      }
      await stageEvent(tx, orderId, 'status', {
        from_status: order.status, status: updated.status, dispatch_state: updated.dispatch_state,
        rider_id: updated.assigned_rider_id, eta_minutes: updated.eta_minutes,
      });
      for (const offerId of offerIdsToCancel) {
        await stageEvent(tx, orderId, 'offer', { offer_id: offerId, rider_id: cancelledRiders.get(offerId), status: 'CANCELLED' });
      }

      await tx.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, note)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, order.status, toStatus, actorId, actorRole, reason ?? null],
      );

      const items = await fetchOrderItems(tx, orderId);
      return {
        retry: false as const,
        fromStatus: order.status,
        order: toCanonicalOrder(updated, items),
        cancelledOfferIds: offerIdsToCancel,
        releasedRiderId: (toStatus === 'DELIVERED' || toStatus === 'CANCELLED') ? order.assigned_rider_id : null,
      };
    });

    if (outcome.retry) {
      if (attempt === maxRetries - 1) {
        throw new AppError(409, 'INVALID_TRANSITION', 'Order state changed concurrently; please retry');
      }
      continue;
    }

    // Post-commit side effects
    if (outcome.releasedRiderId) {
      await removeRiderActiveOrder(outcome.releasedRiderId, orderId).catch(() => undefined);
    }

    await notifyCommitted(orderId);
    return outcome.order;
  }

  throw new AppError(500, 'INTERNAL_ERROR', 'Order transition retry limit reached');
}
