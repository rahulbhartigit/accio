import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import { verifyTokenString } from '../auth.js';
import { config } from '../config.js';
import { errorResponse } from '../errors.js';
import { redis } from '../redis.js';

async function extractVerifiedRateLimitKey(authHeader: string | undefined, fallbackIp: string): Promise<string> {
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const claims = await verifyTokenString(authHeader.slice('Bearer '.length));
      return `user:${claims.sub}`;
    } catch {
      // Invalid/spoofed token falls back to client IP
    }
  }
  return `ip:${fallbackIp}`;
}

export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  if (!config.RATE_LIMIT_ENABLED) return;

  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_DEFAULT_PER_MIN,
    timeWindow: '1 minute',
    redis,
    nameSpace: 'rl:',
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
    allowList: (request) => {
      const url = request.url.split('?')[0] ?? '';
      return (
        url === '/health'
        || url === '/ready'
        || url.startsWith('/docs')
        || url === '/api/payments/webhook'
        || url.startsWith('/api/eval/')
      );
    },
    keyGenerator: async (request) => {
      if (request.user?.sub) return `user:${request.user.sub}`;
      return extractVerifiedRateLimitKey(request.headers.authorization, request.ip);
    },
    errorResponseBuilder: (request, context) => {
      return {
        statusCode: 429,
        ...errorResponse(
          'RATE_LIMITED',
          `Rate limit exceeded. Retry in ${context.after}.`,
          request.id,
          { limit: context.max, retry_after: context.after },
        ),
      };
    },
  });
}
