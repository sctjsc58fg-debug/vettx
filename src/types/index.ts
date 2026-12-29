import { Role } from '@prisma/client';

export interface JwtPayload {
  sub: string;
  email: string;
  role: Role;
  type: 'access' | 'refresh';
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: Role;
}

/**
 * Do NOT re-declare `user` on FastifyRequest: @fastify/jwt already declares
 * `user: UserType` there, and duplicate declarations must match exactly
 * (TS2687/TS2717). Typing FastifyJWT.user below is the supported extension
 * point: request.user becomes AuthenticatedUser after jwtVerify/authenticate.
 */
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtPayload;
    user: AuthenticatedUser;
  }
}