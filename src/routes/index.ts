import { FastifyInstance } from 'fastify';
import { authRoutes } from './auth.routes.js';
import { listingRoutes } from './listing.routes.js';
import { messageRoutes } from './message.routes.js';
import { orderRoutes } from './order.routes.js';
import { adminRoutes } from './admin.routes.js';
import { escrowRoutes } from './escrow.routes.js';
import prisma from '../utils/prisma.js';

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  // Liveness: no DB call, always 200 while process is up.
  app.get('/health', { config: { rateLimit: false } }, async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  // Readiness: verifies DB connectivity (503 when DB is unreachable).
  app.get('/ready', { config: { rateLimit: false } }, async (_request, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return reply.send({ status: 'ready', timestamp: new Date().toISOString() });
    } catch {
      return reply.status(503).send({ status: 'not_ready', timestamp: new Date().toISOString() });
    }
  });

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(listingRoutes, { prefix: '/api/listings' });
  await app.register(messageRoutes, { prefix: '/api/messages' });
  await app.register(orderRoutes, { prefix: '/api/orders' });
  await app.register(adminRoutes, { prefix: '/api/admin' });
  await app.register(escrowRoutes, { prefix: '/api/escrow' });
}
