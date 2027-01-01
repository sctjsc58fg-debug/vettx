import { buildApp } from './app.js';
import { env } from './config/env.js';
import prisma from './utils/prisma.js';
import { depositWatcher } from './services/watcher.service.js';
import { startBackgroundLoops, closeBullQueues } from './services/job.service.js';
import { closeRedis } from './utils/redis.js';

async function main(): Promise<void> {
  const app = await buildApp();

  // Health endpoints for Docker / load balancers.
  // (Registered in routes/index.ts; main() only handles lifecycle here.)
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down gracefully...');
    try {
      await app.close();
      await depositWatcher.releaseLeadership().catch(() => undefined);
      await closeBullQueues().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await prisma.$disconnect();
    } catch (err) {
      app.log.error(err, 'Error during shutdown');
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (err) => app.log.error(err, 'Unhandled rejection'));
  process.on('uncaughtException', (err) => app.log.error(err, 'Uncaught exception'));

    // PROCESS_ROLE: `api` only serves HTTP (jobs enqueue to BullMQ/DB for the worker),
    // `all` (default, back-compat/single-instance) also runs loops + deposit scan in-process.
    if (env.PROCESS_ROLE === 'all') {
      startBackgroundLoops();
      if (env.CHAIN_PROVIDER === 'real') { const tickF = async () => { try { await depositWatcher.scanAll(); } catch (err) { app.log.error(err, 'deposit watcher scan failed'); } }; const iv = setInterval(tickF, Math.max(5, env.DEPOSIT_SCAN_INTERVAL_SEC) * 1000); iv.unref?.(); setTimeout(tickF, 3000).unref?.(); }
    }
try {
    await app.listen({ port: env.PORT, host: env.HOST });
    app.log.info('Server listening on http://' + env.HOST + ':' + env.PORT);
    if (env.NODE_ENV !== 'production') {
      app.log.info('Docs available at http://' + env.HOST + ':' + env.PORT + '/docs');
    }
  } catch (err) {
    app.log.fatal(err, 'Failed to start server');
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  }
}

main();
