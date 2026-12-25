import { registerOperationsRoutes } from './modules/operations/routes.js';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { randomUUID } from 'node:crypto';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { config } from './common/config.js';
import { registerAuthDecorators } from './common/auth.js';
import { closeDatabase } from './common/db.js';
import { AppError, errorResponse } from './common/errors.js';
import { closeRedis } from './common/redis.js';
import { registerHealthRoutes } from './common/plugins/health.js';
import { registerOpenApi } from './common/plugins/openapi.js';
import { registerRateLimit } from './common/plugins/rate-limit.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { closeDispatchQueues } from './modules/dispatch/queues.js';
import { registerDispatchRoutes } from './modules/dispatch/routes.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerLocationRoutes } from './modules/locations/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerSupportRoutes } from './modules/support-ai/routes.js';
import { trackingHub } from './modules/tracking/hub.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: config.TRUST_PROXY_HOP ? (_address: string, hop: number) => hop === 0 : false,
    logger: {
      level: config.LOG_LEVEL,
      redact: {
        paths: ['req.headers.authorization', "req.headers['x-signature']", 'req.url', 'password', 'token'],
        censor: '[REDACTED]',
      },
    },
    requestIdHeader: 'x-request-id',
    genReqId: (request) => {
      const header = request.headers['x-request-id'];
      return typeof header === 'string' && header.length <= 128 ? header : randomUUID();
    },
    bodyLimit: 1_048_576,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerAuthDecorators(app);

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send(errorResponse('NOT_FOUND', 'Route not found', request.id));
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send(
        errorResponse(error.code, error.message, request.id, error.details),
      );
    }
    const errorRecord = typeof error === 'object' && error !== null
      ? error as { validation?: unknown; statusCode?: number; message?: string; error?: unknown }
      : undefined;
    if (errorRecord?.statusCode === 429) {
      const body = errorRecord.error
        ? { error: errorRecord.error }
        : errorResponse('RATE_LIMITED', errorRecord.message ?? 'Rate limit exceeded', request.id);
      return reply.code(429).send(body);
    }
    if (errorRecord?.validation) {
      return reply.code(400).send(
        errorResponse('VALIDATION_ERROR', 'Request validation failed', request.id, {
          issues: errorRecord.validation,
        }),
      );
    }
    if (errorRecord?.statusCode === 400) {
      return reply.code(400).send(errorResponse('VALIDATION_ERROR', errorRecord.message ?? 'Bad request', request.id));
    }
    request.log.error({ err: error }, 'Unhandled request error');
    return reply.code(500).send(errorResponse('INTERNAL_ERROR', 'An unexpected error occurred', request.id));
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-request-id', request.id);
    return payload;
  });

  if (config.CORS_ORIGIN !== 'disabled') {
    await app.register(cors, { origin: config.CORS_ORIGIN === '*' ? true : config.CORS_ORIGIN });
  }
  await app.register(helmet, { contentSecurityPolicy: false });
  await registerOpenApi(app);
  await registerRateLimit(app);
  await registerHealthRoutes(app);
  app.get('/', { schema: { hide: true } }, async (_request, reply) => reply.redirect('/docs'));

  registerAuthRoutes(app);
  registerOrderRoutes(app);
  await registerPaymentRoutes(app);
  registerLocationRoutes(app);
  registerDispatchRoutes(app);
  registerTrackingRoutes(app);
  registerSupportRoutes(app);
  registerOperationsRoutes(app);
  registerEvalRoutes(app);

  app.addHook('onClose', async () => {
    await Promise.allSettled([
      trackingHub.close(),
      closeDispatchQueues(),
      closeDatabase(),
      closeRedis(),
    ]);
  });

  return app;
}
