import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import type { OpenAPIV3 } from 'openapi-types';
import { webhookBodySchema } from '../../modules/payments/routes.js';

const errors: Record<number, string> = {
  400: 'Invalid request or missing required input',
  401: 'Missing or invalid credentials or webhook signature',
  403: 'Role or ownership check failed',
  404: 'Resource not found',
  409: 'Conflicting request or invalid state transition',
  429: 'Rate or connection limit exceeded',
  500: 'Internal server error',
};

function documentOperation(path: string, operation: OpenAPIV3.OperationObject) {
  const webhook = path === '/api/payments/webhook';
  const tracking = path === '/api/orders/{id}/track';
  const auth = path.startsWith('/api/auth/');
  const evaluation = path.startsWith('/api/eval/');
  const protectedRoute = !auth && !evaluation && !webhook;
  if (protectedRoute) operation.security = [{ BearerAuth: [] }];

  const codes = [400, 500];
  if (!evaluation && !webhook) codes.push(429);
  if (protectedRoute) codes.push(401, 403);
  if (webhook || path === '/api/auth/login') codes.push(401);
  if (webhook || path.includes('{') || path === '/api/orders') codes.push(404);
  if (path === '/api/auth/register' || path === '/api/orders' || /\/(accept|decline|status)$/.test(path)) codes.push(409);
  for (const code of codes) {
    operation.responses[code] = {
      description: errors[code]!,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
    };
  }

  const parameters = operation.parameters ??= [];
  if (path === '/api/orders') {
    parameters.push({
      name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 128 },
      description: 'Unique per customer for 24 hours. Retry the same payload to replay the original order.',
    });
    const response = operation.responses['201'];
    if (response && !('$ref' in response)) {
      response.headers = { 'Idempotency-Replayed': { schema: { type: 'boolean' }, description: 'True on a replay' } };
    }
  }
  if (webhook) {
    parameters.push({
      name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' },
      description: 'Use t=<Unix seconds>,v1=<hex HMAC-SHA256> over the timestamp, a dot and the exact JSON request bytes.',
    });
  }
  if (path === '/api/riders/{id}/offers/stream') {
    operation.responses['200'] = {
      description: 'Rider-only SSE. Each offers event replaces the inbox. Reconnect for a fresh snapshot.',
      content: { 'text/event-stream': {schema:{type:'string'}, example:'event: offers\ndata: {"offers":[]}\n\n'} },
    };
  }
  if (tracking) {
    operation.security = [{ BearerAuth: [] }, { TrackingToken: [] }];
    parameters.push({
      name: 'Last-Event-ID', in: 'header', schema: { type: 'string' },
      description: 'Resume after this Redis Stream ID, excluding that event.',
    });
    operation.responses['200'] = {
      description: 'SSE snapshot or replay followed by live status, location, offer and payment events. Heartbeats are comments.',
      content: { 'text/event-stream': { schema: { type: 'string' }, example: 'event: snapshot\ndata: {"status":"READY"}\n\n' } },
    };
  }
}

export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      // The Zod converter uses OpenAPI 3.0 nullable schemas.
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        description: 'Order dispatch and live tracking backend API',
        version: '0.1.0',
      },
      components: {
        securitySchemes: {
          BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          TrackingToken: { type: 'apiKey', in: 'query', name: 'token', description: 'JWT for browser EventSource only' },
        },
        schemas: {
          ErrorResponse: {
            type: 'object', required: ['error'], properties: {
              error: {
                type: 'object', required: ['code', 'message', 'request_id'],
                properties: { code: { type: 'string' }, message: { type: 'string' }, request_id: { type: 'string' }, details: {} },
              },
            },
          },
        },
      },
    },
    transform(input) {
      // Webhook validation must run on raw bytes before parsing. Add the body
      // to documentation only so Fastify cannot modify it before verification.
      if (input.url === '/api/payments/webhook') {
        return jsonSchemaTransform({ ...input, schema: { ...input.schema, body: webhookBodySchema } });
      }
      return jsonSchemaTransform(input);
    },
    transformObject(input) {
      if ('swaggerObject' in input) return input.swaggerObject;
      const doc = input.openapiObject as Partial<OpenAPIV3.Document>;
      for (const [path, item] of Object.entries(doc.paths ?? {})) {
        if (!path.startsWith('/api/')) continue;
        if (item?.get) documentOperation(path, item.get);
        if (item?.post) documentOperation(path, item.post);
      }
      return doc;
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
    staticCSP: true,
  });
}
