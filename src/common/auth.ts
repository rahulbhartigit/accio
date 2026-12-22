import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { config } from './config.js';
import { AppError } from './errors.js';

export const roles = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof roles)[number];

export interface AuthClaims extends JWTPayload {
  sub: string;
  role: Role;
}

const jwtSecret = new TextEncoder().encode(config.JWT_SECRET);

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthClaims | null;
  }
}

export function registerAuthDecorators(app: import('fastify').FastifyInstance): void {
  app.decorateRequest('user', null);
}

export async function issueToken(user: { id: string; role: Role }): Promise<string> {
  return new SignJWT({ role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuer('tomato-live')
    .setIssuedAt()
    .setExpirationTime(config.JWT_EXPIRES_IN)
    .sign(jwtSecret);
}

export async function verifyTokenString(token: string): Promise<AuthClaims> {
  try {
    const { payload } = await jwtVerify(token, jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'tomato-live',
    });
    if (typeof payload.sub !== 'string' || !roles.includes(payload.role as Role)) {
      throw new Error('Invalid token claims');
    }
    return payload as AuthClaims;
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'The Bearer token is invalid or expired');
  }
}

export async function verifyBearerToken(request: FastifyRequest): Promise<AuthClaims> {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) {
    throw new AppError(401, 'UNAUTHORIZED', 'A Bearer token is required');
  }
  return verifyTokenString(authorization.slice('Bearer '.length));
}

export const authenticate: preHandlerHookHandler = async (request) => {
  request.user = await verifyBearerToken(request);
};

export function requireRoles(...allowedRoles: Role[]): preHandlerHookHandler {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.user) request.user = await verifyBearerToken(request);
    if (!allowedRoles.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', 'This role is not allowed to perform this action');
    }
  };
}
