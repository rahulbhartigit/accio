import { config } from '../../src/common/config.js';
import { redis } from '../../src/common/redis.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';

describe('M0 walking skeleton (real Postgres and Redis)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves liveness with a correlation request id', async () => {
    const response = await app.inject({ method: 'GET', url: '/health', headers: { 'x-request-id': 'm0-health-check' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['x-request-id']).toBe('m0-health-check');
  });

  it('checks real Postgres and Redis readiness', async () => {
    const response = await app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready', postgres: 'up', redis: 'up' });
  });

  it('reports a missing production dispatch worker without failing process liveness', async () => {
    const key = 'dispatch:worker:heartbeat';
    const original = config.REQUIRE_WORKER_HEARTBEAT;
    config.REQUIRE_WORKER_HEARTBEAT = true;
    try {
      await redis.del(key);
      const missing = await app.inject('/ready');
      expect(missing.statusCode).toBe(503);
      expect(missing.json().worker).toBe('down');
      expect((await app.inject('/health')).statusCode).toBe(200);
      await redis.set(key,'ok','EX',30);
      expect((await app.inject('/ready')).statusCode).toBe(200);
    } finally {
      config.REQUIRE_WORKER_HEARTBEAT = original;
      await redis.del(key);
    }
  });

  it('opens the public docs from the base URL without authentication', async () => {
    const response = await app.inject('/');
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/docs');
  });

  it('serves Swagger UI and OpenAPI JSON', async () => {
    const ui = await app.inject({ method: 'GET', url: '/docs' });
    const specification = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(ui.statusCode).toBe(200);
    expect(specification.statusCode).toBe(200);
    expect(specification.json().openapi).toMatch(/^3\./);
    expect(specification.json().paths['/health']).toBeDefined();
  });

  it('serves the Swagger stylesheet and JavaScript bundle with the correct content types', async () => {
    for (const [asset, type] of [['swagger-ui.css', 'text/css'], ['swagger-ui-bundle.js', 'javascript']] as const) {
      const response = await app.inject('/docs/static/' + asset);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain(type);
      expect(response.body.length).toBeGreaterThan(1000);
    }
  });

  it('documents security, required headers, raw webhook JSON, SSE, admin responses and errors', async () => {
    const { paths, components } = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    expect(components.securitySchemes.BearerAuth.scheme).toBe('bearer');
    expect(paths['/api/auth/register'].post.security ?? []).toEqual([]);
    const create = paths['/api/orders'].post;
    expect(create.security).toEqual([{ BearerAuth: [] }]);
    expect(create.parameters).toContainEqual(expect.objectContaining({
      in: 'header', name: 'Idempotency-Key', required: true,
    }));
    expect(create.responses['409'].content['application/json'].schema.$ref).toBe('#/components/schemas/ErrorResponse');
    expect(components.schemas.ErrorResponse.properties.error.required).toContain('request_id');
    expect(create.responses['201'].headers['Idempotency-Replayed']).toBeDefined();
    const webhook = paths['/api/payments/webhook'].post;
    expect(webhook.security ?? []).toEqual([]);
    expect(webhook.parameters).toContainEqual(expect.objectContaining({
      in: 'header', name: 'X-Signature', required: true,
    }));
    expect(webhook.requestBody.content['application/json'].schema.required).toContain('data');
    expect(webhook.responses['200'].content['application/json'].schema.properties.status.enum).toContain('duplicate');
    const inbox = paths['/api/riders/{id}/offers/stream'].get;
    expect(inbox.security).toEqual([{ BearerAuth: [] }]);
    expect(inbox.responses['200'].content['text/event-stream']).toBeDefined();
    const track = paths['/api/orders/{id}/track'].get;
    expect(track.security).toEqual([{ BearerAuth: [] }, { TrackingToken: [] }]);
    expect(track.parameters).toContainEqual(expect.objectContaining({ name: 'Last-Event-ID', in: 'header' }));
    expect(track.responses['200'].content['text/event-stream']).toBeDefined();
    for (const [path, field] of [['/api/admin/orders/{id}/delays', 'classifications'], ['/api/admin/metrics/dispatch', 'orders_by_status']] as const) {
      expect(paths[path].get.responses['200'].content['application/json'].schema.properties[field]).toBeDefined();
    }
    for (const [path, methods] of Object.entries(paths)) {
      if (!path.startsWith('/api/') || /^\/api\/(auth|eval|payments)\//.test(path)) continue;
      for (const method of Object.values(methods as Record<string, { security: unknown[] }>)) {
        expect(method.security).toContainEqual({ BearerAuth: [] });
      }
    }
  });

  it('uses the standard error format for unknown routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/missing-route' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: { code: 'NOT_FOUND', message: 'Route not found', request_id: expect.any(String) },
    });
  });
});
