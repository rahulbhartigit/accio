import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { verifyBearerToken, verifyTokenString, type AuthClaims } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DispatchState, OrderStatus, PaymentStatus } from '../../common/types.js';
import { computeEta } from '../locations/eta.js';
import { getActiveRiderPosition } from '../locations/service.js';
import { compareStreamIds, trackingHub } from './hub.js';
import { replayTrackingEvents, type TrackingEnvelope } from './publisher.js';

const paramsSchema = z.object({
  id: z.string().uuid(),
});

const querySchema = z.object({
  token: z.string().min(1).optional(),
});

interface OrderTrackRow {
  id: string;
  customer_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_state: DispatchState;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  shortage_minutes: number;
  prep_eta_minutes: number;
  eta_minutes: number | null;
  accepted_at: Date | null;
  support_alert: boolean;
  version: number;
}

function formatSseFrame(envelope: TrackingEnvelope): string {
  return `id: ${envelope.id}\nevent: ${envelope.event}\ndata: ${JSON.stringify(envelope.data)}\n\n`;
}

function formatSnapshotFrame(data: Record<string, unknown>): string {
  return `event: snapshot\ndata: ${JSON.stringify(data)}\n\n`;
}

async function authenticateTracking(request: FastifyRequest, queryToken?: string): Promise<AuthClaims> {
  if (request.headers.authorization) {
    return verifyBearerToken(request);
  }
  if (queryToken) {
    return verifyTokenString(queryToken);
  }
  throw new AppError(401, 'UNAUTHORIZED', 'A Bearer token or ?token= query parameter is required');
}

export function registerTrackingRoutes(app: FastifyInstance): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get('/api/orders/:id/track', {
    schema: {
      tags: ['tracking'],
      summary: 'Subscribe to live order status, payment, offer, and rider location events via SSE',
      params: paramsSchema,
      querystring: querySchema,
    },
  }, async (request, reply) => {
    const user = await authenticateTracking(request, request.query.token);
    const orderId = request.params.id;

    // Only customer (owner) and admin may subscribe — deny restaurant/rider
    if (user.role !== 'customer' && user.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the owning customer or an admin may track an order');
    }

    const loadOrder = () => db.query<OrderTrackRow>(
      `SELECT id, customer_id, assigned_rider_id, status, payment_status, dispatch_state,
              pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, eta_minutes, accepted_at, version, shortage_minutes,
              (SELECT prep_eta_minutes FROM restaurants WHERE id=orders.restaurant_id) AS prep_eta_minutes,
              EXISTS(SELECT 1 FROM delivery_alerts WHERE order_id=orders.id AND resolved_at IS NULL) AS support_alert
       FROM orders
       WHERE id = $1`,
      [orderId],
    );
    let order = (await loadOrder()).rows[0];
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    if (user.role === 'customer' && order.customer_id !== user.sub) {
      throw new AppError(403, 'FORBIDDEN', 'You can only track your own orders');
    }

    if (trackingHub.getTotalClients() >= config.SSE_MAX_CONNECTIONS_GLOBAL) {
      throw new AppError(429, 'RATE_LIMITED', 'Server SSE connection limit reached');
    }
    if (trackingHub.getUserClientCount(user.sub) >= config.SSE_MAX_CONNECTIONS_PER_USER) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many concurrent tracking streams for this user');
    }

    const lastEventIdHeader = request.headers['last-event-id'];
    const lastEventId = typeof lastEventIdHeader === 'string' && lastEventIdHeader.trim().length > 0
      ? lastEventIdHeader.trim()
      : null;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'x-request-id': request.id,
    });
    res.flushHeaders?.();

    const buffer: TrackingEnvelope[] = [];
    let replaying = true;
    let closed = false;
    let lastSentStreamId: string | null = lastEventId;
    let terminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';

    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      res.write(chunk);
    };

    let snapshotVersion = 0;
    const sendEvent = async (envelope: TrackingEnvelope): Promise<boolean> => {
      if (closed) return false;
      if (typeof envelope.data.version === 'number' && envelope.data.version <= snapshotVersion) return false;
      if (lastSentStreamId && compareStreamIds(envelope.id, lastSentStreamId) <= 0) {
        return false;
      }
      if (envelope.event === 'location') {
        if (terminal || !envelope.data.rider_id) return false;
        // Check the assignment at delivery time for both live and replayed GPS.
        const current = await db.query(
          `SELECT 1 FROM orders WHERE id=$1 AND assigned_rider_id=$2 AND status IN ('READY','PICKED_UP')
             AND date_trunc('milliseconds',assigned_at) IS NOT DISTINCT FROM $3::timestamptz`,
          [orderId, envelope.data.rider_id, envelope.data.assigned_at ?? null]);
        if (!current.rowCount) return false;
      }
      if (envelope.event === 'status' &&
          (envelope.data.status === 'DELIVERED' || envelope.data.status === 'CANCELLED')) {
        terminal = true;
      }
      lastSentStreamId = envelope.id;
      safeWrite(formatSseFrame(envelope));
      return true;
    };

    let delivery = Promise.resolve();
    const enqueue = (event: TrackingEnvelope) => {
      delivery = delivery.then(async () => { await sendEvent(event); }).catch(() => { res.end(); });
    };
    const unsubscribe = await trackingHub.subscribe(orderId, user.sub, (event) => {
      if (replaying) buffer.push(event);
      else enqueue(event);
    });

    const heartbeat = setInterval(() => {
      safeWrite(': ping\n\n');
    }, config.SSE_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      void unsubscribe();
    };

    request.raw.once('close', cleanup);
    res.once('close', cleanup);

    try {
      let sentReplay = false;
      if (lastEventId) {
        const missed = await replayTrackingEvents(orderId, lastEventId, true).catch(() => []);
        for (const envelope of missed) {
          if (await sendEvent(envelope)) sentReplay = true;
        }
      }

      if (!sentReplay) {
        // Subscription is already buffering. Never retain a future or lost cursor.
        lastSentStreamId = null;
        order = (await loadOrder()).rows[0]!;
        snapshotVersion = order.version;
        terminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
        const riderPos = await getActiveRiderPosition(order).catch(() => null);
        const eta = computeEta({
          status: order.status,
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          riderLocation: riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : null,
          assignedRiderId: order.assigned_rider_id,
          acceptedAt: order.accepted_at,
          prepEtaMinutes: order.prep_eta_minutes,
          shortageMinutes: order.shortage_minutes, previousEtaMinutes: order.eta_minutes,
        });
        safeWrite(formatSnapshotFrame({
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          support_alert: order.support_alert,
          version: order.version,
          dispatch_state: order.dispatch_state,
          rider_id: order.assigned_rider_id,
          lat: riderPos?.lat ?? null,
          lng: riderPos?.lng ?? null,
          eta_minutes: eta.etaMinutes,
          phase: eta.phase,
          ts: new Date().toISOString(),
        }));
      }

      replaying = false;
      for (const envelope of buffer) enqueue(envelope);
      buffer.length = 0;
    } catch {
      cleanup();
      if (!res.writableEnded) res.end();
    }
  });
}
