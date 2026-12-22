import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { db } from '../../common/db.js';
import { AppError } from '../../common/errors.js';
import { issueToken, type Role } from '../../common/auth.js';
import { hashPassword, verifyPassword } from './password.js';

const registerBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  password: z.string().min(8).max(128),
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
}).refine((body) => (body.lat === undefined) === (body.lng === undefined), {
  message: 'lat and lng must be provided together',
  path: ['lat'],
}).refine((body) => body.role !== 'restaurant' || (body.lat !== undefined && body.lng !== undefined), {
  message: 'Restaurant registration requires pickup coordinates',
  path: ['lat'],
});

const loginBody = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  password: z.string().min(1).max(128),
});

const userResponse = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string().email(),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
});

const authResponse = z.object({ user: userResponse, token: z.string() });
const dummyPasswordHash = `scrypt$${'00'.repeat(16)}$${'00'.repeat(64)}`;

interface UserRecord {
  id: string;
  name: string;
  email: string;
  role: Role;
  password_hash: string;
}

function publicUser(user: Pick<UserRecord, 'id' | 'name' | 'email' | 'role'>) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

export function registerAuthRoutes(app: FastifyInstance): void {
  const authApp = app.withTypeProvider<ZodTypeProvider>();
  authApp.post('/api/auth/register', {
    schema: {
      tags: ['auth'],
      summary: 'Register a customer, restaurant, or rider account',
      description: 'Restaurants must provide both pickup coordinates. Customers and riders may omit both.',
      body: registerBody,
      response: { 201: authResponse },
    },
  }, async (request, reply) => {
    const body = request.body;
    const passwordHash = await hashPassword(body.password);
    const client = await db.connect();
    let user: UserRecord | undefined;

    try {
      await client.query('BEGIN');
      const inserted = await client.query<UserRecord>(
        `INSERT INTO users (name, email, password_hash, role, default_lat, default_lng)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO NOTHING
         RETURNING id, name, email, role, password_hash`,
        [body.name, body.email, passwordHash, body.role, body.lat ?? null, body.lng ?? null],
      );
      user = inserted.rows[0];
      if (!user) throw new AppError(409, 'DUPLICATE_EMAIL', 'An account with this email already exists');

      if (body.role === 'rider') {
        await client.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [user.id, body.capacity ?? 2]);
      } else if (body.role === 'restaurant') {
        await client.query(
          'INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)',
          [user.id, body.name, body.lat, body.lng],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    if (!user) throw new Error('User insert completed without a returned row');
    return reply.code(201).send({ user: publicUser(user), token: await issueToken(user) });
  });

  authApp.post('/api/auth/login', {
    schema: {
      tags: ['auth'],
      summary: 'Log in and receive a JWT',
      body: loginBody,
      response: { 200: authResponse },
    },
  }, async (request) => {
    const { rows } = await db.query<UserRecord>(
      'SELECT id, name, email, role, password_hash FROM users WHERE email = $1',
      [request.body.email],
    );
    const user = rows[0];
    const isValid = await verifyPassword(request.body.password, user?.password_hash ?? dummyPasswordHash);
    if (!user || !isValid) throw new AppError(401, 'UNAUTHORIZED', 'Email or password is incorrect');
    return { user: publicUser(user), token: await issueToken(user) };
  });
}
