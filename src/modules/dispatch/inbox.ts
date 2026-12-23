import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { config } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { trackingHub } from '../tracking/hub.js';
import { getRiderActiveOffers } from './service.js';

export function registerOfferStream(app: FastifyInstance) {
  const connections = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of connections) close();
  });
  app.withTypeProvider<ZodTypeProvider>().get('/api/riders/:id/offers/stream', {
    preHandler: [authenticate, requireRoles('rider')],
    schema: {
      tags: ['dispatch'], summary: 'Stream the authenticated rider’s current offer inbox',
      params: z.object({ id: z.string().uuid() }),
    },
  }, async (request, reply) => {
    const rider = request.user!.sub;
    if (request.params.id !== rider) throw new AppError(403,'FORBIDDEN','Only your own offers are available');
    if (trackingHub.getTotalClients() >= config.SSE_MAX_CONNECTIONS_GLOBAL ||
        trackingHub.getUserClientCount(rider) >= config.SSE_MAX_CONNECTIONS_PER_USER) {
      throw new AppError(429,'RATE_LIMITED','Too many open streams');
    }
    const socket = reply.raw;
    const expires = (request.user!.exp ?? 0) * 1000;
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      connections.delete(close);
      void unsubscribe();
      if (!socket.destroyed) socket.end();
    }
    let reading = false;
    let dirty = false;
    let last = '';
    // Coalesce invalidations during a read. A late event cannot restore a stale offer.
    async function refresh() {
      dirty = true;
      if (reading || !socket.headersSent) return;
      reading = true;
      try {
        while (dirty && !closed) {
          dirty = false;
          const data = JSON.stringify(await getRiderActiveOffers(rider));
          if (closed || Date.now() >= expires) return close();
          const frame = last === data ? ': ping' : 'event: offers\ndata: ' + data;
          last = data;
          if (!socket.write(frame+'\n\n')) return close();
        }
      } catch (err) {
        request.log.warn({err},'Offer stream refresh failed');
        close();
      } finally {
        reading = false;
      }
    }
    // Subscribe before reading. Every connection starts with an authoritative snapshot.
    const unsubscribe = await trackingHub.subscribe('inbox:'+rider, rider, () => void refresh());
    const heartbeat = setInterval(() => void refresh(), config.SSE_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    if (socket.destroyed) return close();
    connections.add(close);
    socket.once('close',close);
    socket.once('error',close);
    reply.hijack();
    for (const [key,value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) socket.setHeader(key,value);
    }
    socket.writeHead(200,{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'private, no-store, no-transform',
      'X-Accel-Buffering':'no',
    });
    await refresh();
  });
}
