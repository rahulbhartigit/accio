import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { decisions, decisionsSchema, snapshot, snapshotSchema } from './service.js';
import { dashboard } from './dashboard.js';

export function registerOperationsRoutes(app:FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const preHandler = [authenticate,requireRoles('admin')];
  typed.get('/api/admin/operations', {
    preHandler, schema:{tags:['admin'],response:{200:snapshotSchema}},
  }, async (_,reply) => {
    reply.header('Cache-Control','no-store');
    return snapshot();
  });
  typed.get('/api/admin/orders/:id/decisions', {
    preHandler, schema:{tags:['admin'],params:z.object({id:z.string().uuid()}),response:{200:decisionsSchema}},
  }, async (request,reply) => {
    reply.header('Cache-Control','no-store');
    return decisions(request.params.id);
  });
  app.get('/ops',{schema:{hide:true}},async (_,reply) => {
    const nonce = randomBytes(18).toString('base64');
    reply.header('Cache-Control','no-store').header('Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'`);
    return reply.type('text/html').send(dashboard(nonce));
  });
}
