import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/common/config.js';
import { db } from '../../src/common/db.js';
import { requireRoles } from '../../src/common/auth.js';

const jwtSecret = new TextEncoder().encode(config.JWT_SECRET);

describe('M1 authentication', () => {
  let app: FastifyInstance;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    app = await buildApp();
    app.get('/__test/customer', { preHandler: requireRoles('customer') }, async (request) => ({
      sub: request.user?.sub,
    }));
    await app.ready();
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
    await app.close();
  });

  async function register(role: 'customer' | 'restaurant' | 'rider' = 'customer') {
    const email = `auth-${randomUUID()}@example.test`;
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Test User', email, password: 'correct horse battery', role },
    });
    if (response.statusCode === 201) createdUserIds.push(response.json().user.id as string);
    return { email, response };
  }

  it('registers users, stores role profiles, and returns a signed JWT without password data', async () => {
    const { response } = await register('rider');
    expect(response.statusCode).toBe(201);
    expect(response.json().user).toMatchObject({ name: 'Test User', role: 'rider' });
    expect(response.json().user).not.toHaveProperty('password_hash');

    const { payload, protectedHeader } = await jwtVerify(response.json().token as string, jwtSecret, {
      issuer: 'tomato-live',
      algorithms: ['HS256'],
    });
    expect(protectedHeader.alg).toBe('HS256');
    expect(payload).toMatchObject({ sub: response.json().user.id, role: 'rider' });
    expect(payload.exp).toBeTypeOf('number');

    const rider = await db.query<{ capacity: number }>('SELECT capacity FROM riders WHERE id = $1', [payload.sub]);
    expect(rider.rows[0]?.capacity).toBe(2);
  });

  it('logs in with case-insensitive email and rejects incorrect credentials', async () => {
    const { email, response: registration } = await register();
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: email.toUpperCase(), password: 'correct horse battery' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.id).toBe(registration.json().user.id);

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'wrong password' },
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json().error.code).toBe('UNAUTHORIZED');
  });

  it('requires restaurant pickup coordinates before creating an account', async () => {
    const { email, response } = await register('restaurant');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
    const valid = await app.inject({
      method: 'POST', url: '/api/auth/register',
      payload: { email, role: 'restaurant', name: 'Test Cafe', password: 'password1234', lat: 0, lng: 0 },
    });
    expect(valid.statusCode).toBe(201);
    const id = valid.json().user.id;
    createdUserIds.push(id);
    const profile = await db.query('SELECT lat, lng FROM restaurants WHERE id = $1', [id]);
    expect(profile.rows).toEqual([{ lat: 0, lng: 0 }]);
  });

  it('rejects duplicate email and invalid registration input using the standard envelope', async () => {
    const { email } = await register();
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Other', email: email.toUpperCase(), password: 'another secure password', role: 'customer' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('DUPLICATE_EMAIL');

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Admin', email: `admin-${randomUUID()}@example.test`, password: 'long enough password', role: 'admin' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('authenticates bearer tokens and enforces role guards', async () => {
    const { response: customer } = await register('customer');
    const { response: rider } = await register('rider');
    const allowed = await app.inject({
      method: 'GET',
      url: '/__test/customer',
      headers: { authorization: `Bearer ${customer.json().token}` },
    });
    expect(allowed.statusCode).toBe(200);

    const forbidden = await app.inject({
      method: 'GET',
      url: '/__test/customer',
      headers: { authorization: `Bearer ${rider.json().token}` },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('FORBIDDEN');

    const unauthenticated = await app.inject({ method: 'GET', url: '/__test/customer' });
    expect(unauthenticated.statusCode).toBe(401);
  });
});
