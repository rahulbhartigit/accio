import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { verifyBearerToken, verifyTokenString, type AuthClaims } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import type { DispatchState, OrderStatus, PaymentStatus } from '../../common/types.js';
import { computeEta } from '../locations/eta.js';
import { getRiderPosition } from '../locations/service.js';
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
  eta_minutes: number | null;
  accepted_at: Date | null;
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

    const { rows } = await db.query<OrderTrackRow>(
      `SELECT id, customer_id, assigned_rider_id, status, payment_status, dispatch_state,
              pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, eta_minutes, accepted_at
       FROM orders
       WHERE id = $1`,
      [orderId],
    );
    const order = rows[0];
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

    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      res.write(chunk);
    };

    const handleLiveEvent = (envelope: TrackingEnvelope) => {
      if (replaying) {
        buffer.push(envelope);
        return;
      }
      if (lastSentStreamId && compareStreamIds(envelope.id, lastSentStreamId) <= 0) {
        return;
      }
      lastSentStreamId = envelope.id;
      safeWrite(formatSseFrame(envelope));
    };

    const unsubscribe = await trackingHub.subscribe(orderId, user.sub, handleLiveEvent);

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
        const missed = await replayTrackingEvents(orderId, lastEventId).catch(() => []);
        if (missed.length > 0) {
          for (const envelope of missed) {
            lastSentStreamId = envelope.id;
            safeWrite(formatSseFrame(envelope));
          }
          sentReplay = true;
        }
      }

      if (!sentReplay) {
        const riderPos = order.assigned_rider_id
          ? await getRiderPosition(order.assigned_rider_id).catch(() => null)
          : null;
        const eta = computeEta({
          status: order.status,
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          riderLocation: riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : null,
          assignedRiderId: order.assigned_rider_id,
          acceptedAt: order.accepted_at,
          previousEtaMinutes: order.eta_minutes,
        });
        safeWrite(formatSnapshotFrame({
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          dispatch_state: order.dispatch_state,
          rider_id: order.assigned_rider_id,
          lat: riderPos?.lat ?? null,
          lng: riderPos?.lng ?? null,
          eta_minutes: eta.etaMinutes ?? order.eta_minutes,
          phase: eta.phase,
          ts: new Date().toISOString(),
        }));
      }

      replaying = false;
      for (const envelope of buffer) {
        if (lastSentStreamId && compareStreamIds(envelope.id, lastSentStreamId) <= 0) {
          continue;
        }
        lastSentStreamId = envelope.id;
        safeWrite(formatSseFrame(envelope));
      }
      buffer.length = 0;
    } catch {
      cleanup();
      if (!res.writableEnded) res.end();
    }
  });
}
