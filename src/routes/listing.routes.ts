import { FastifyInstance, FastifyRequest } from 'fastify';
import { ListingController } from '../controllers/listing.controller.js';
import { ListingService } from '../services/listing.service.js';
import { validate } from '../middleware/validate.js';
import { cuidParamSchema } from '../utils/pagination.js';
import { authenticate } from '../middleware/auth.js';
import { createListingSchema, updateListingSchema, listingQuerySchema } from '../validators/listing.js';
import prisma from '../utils/prisma.js';

type OptionalAuthRequest = FastifyRequest;

/** Best-effort optional auth: attaches request.user when a valid token is present, never rejects. */
async function optionalAuthenticate(request: OptionalAuthRequest): Promise<void> {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return;
  try {
    const decoded = await request.jwtVerify<{ sub: string; type: string }>();
    if (decoded.type !== 'access') return;
    const user = await prisma.user.findFirst({
      where: { id: decoded.sub, deletedAt: null },
      select: { id: true, email: true, role: true, isBanned: true, bannedUntil: true },
    });
    if (!user) return;
    const banned = user.isBanned && (!user.bannedUntil || user.bannedUntil > new Date());
    if (banned) return;
    (request as { user?: unknown }).user = { id: user.id, email: user.email, role: user.role };
  } catch {
    // Ignore invalid/expired tokens on public routes.
  }
}

export async function listingRoutes(app: FastifyInstance): Promise<void> {
  const service = new ListingService();
  const controller = new ListingController(service);

  // Generic route registrations keep Body/Querystring/Params types flowing
  // from the controller signatures into Fastify's RouteHandlerMethod.
  app.get<{ Querystring: import('../validators/listing.js').ListingQueryInput }>(
    '/',
    { preHandler: [optionalAuthenticate, validate(listingQuerySchema, 'query')] },
    controller.search,
  );
  app.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: [optionalAuthenticate, validate(cuidParamSchema, 'params')] },
    controller.getById,
  );

  app.post<{ Body: import('../validators/listing.js').CreateListingInput }>(
    '/',
    { preHandler: [authenticate, validate(createListingSchema)] },
    controller.create,
  );
  app.patch<{ Params: { id: string }; Body: import('../validators/listing.js').UpdateListingInput }>(
    '/:id',
    { preHandler: [authenticate, validate(cuidParamSchema, 'params'), validate(updateListingSchema)] },
    controller.update,
  );
  app.delete<{ Params: { id: string } }>('/:id', { preHandler: [authenticate, validate(cuidParamSchema, 'params')] }, controller.delete);
  app.post<{ Params: { id: string } }>('/:id/sold', { preHandler: [authenticate, validate(cuidParamSchema, 'params')] }, controller.markSold);
}