import { FastifyRequest, FastifyReply } from 'fastify';
import { Role } from '@prisma/client';
import { UnauthorizedError, ForbiddenError } from '../utils/errors.js';
import prisma from '../utils/prisma.js';
import type { JwtPayload } from '../types/index.js';

/** True when a ban is still in force (permanent, or not yet expired). */
export function isActivelyBanned(user: { isBanned: boolean; bannedUntil: Date | null }): boolean {
  return user.isBanned && (!user.bannedUntil || user.bannedUntil > new Date());
}

/**
 * Verifies the access JWT, then re-checks the user row so bans, deletions
 * and role changes take effect immediately instead of at token expiry.
 */
export async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  try {
    const decoded = await request.jwtVerify<JwtPayload>();
    if (decoded.type !== 'access') {
      throw new UnauthorizedError('Invalid token type');
    }

    const user = await prisma.user.findFirst({
      where: { id: decoded.sub, deletedAt: null },
      select: { id: true, email: true, role: true, isBanned: true, bannedUntil: true },
    });
    if (!user) throw new UnauthorizedError('User not found');
    if (isActivelyBanned(user)) throw new ForbiddenError('Account is banned');

    request.user = { id: user.id, email: user.email, role: user.role };
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) throw err;
    throw new UnauthorizedError('Invalid or expired token');
  }
}

/** Factory: only allow the given roles. Use after `authenticate`. */
export function requireRoles(...roles: Role[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!request.user) throw new UnauthorizedError();
    if (!roles.includes(request.user.role)) {
      throw new ForbiddenError('Insufficient permissions');
    }
  };
}

export const requireAuth = authenticate;
/** Pre-handler arrays kept for backwards-compatible route definitions. */
export const requireAdmin = [authenticate, requireRoles(Role.ADMIN)];
export const requireModerator = [authenticate, requireRoles(Role.MODERATOR, Role.ADMIN)];
export const requireUser = [authenticate, requireRoles(Role.USER, Role.MODERATOR, Role.ADMIN)];
