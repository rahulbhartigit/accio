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

  it('serves Swagger UI and OpenAPI JSON', async () => {
    const ui = await app.inject({ method: 'GET', url: '/docs' });
    const specification = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(ui.statusCode).toBe(200);
    expect(specification.statusCode).toBe(200);
    expect(specification.json().openapi).toMatch(/^3\./);
    expect(specification.json().paths['/health']).toBeDefined();
  });

  it('uses the standard error format for unknown routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/missing-route' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: { code: 'NOT_FOUND', message: 'Route not found', request_id: expect.any(String) },
    });
  });
});
