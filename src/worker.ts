/**
 * Dedicated worker process (same build as API):
 *  /process role worker: node dist/worker.js
 * Consumes BullMQ per-lane, per-chain queues (submit-<chain> / confirm-<chain>, plus
 * *-general) when Redis is configured, polls the DB BackgroundJob table as a safety net, runs periodic
 * reconciliation (auto-release + stuck broadcasts + order expiry) and the deposit
 * watcher scan. All job execution goes through JobService's atomic DB claim, so
 * running extra workers is safe (no double-processing).
 */
import 'dotenv/config';
import { env } from './config/env.js';
import prisma from './utils/prisma.js';
import { jobService, startBackgroundLoops, QUEUES, parseQueueName, closeBullQueues } from './services/job.service.js';
import { depositWatcher } from './services/watcher.service.js';
import { redisEnabled, closeRedis } from './utils/redis.js';

async function startBullWorkers(): Promise<unknown[]> {
  if (!redisEnabled() || (env.JOB_QUEUE ?? 'bullmq') !== 'bullmq') return [];
  const { Worker } = await import('bullmq');
  const RedisCtor = (await import('ioredis')).Redis;
  const workers: unknown[] = [];
  for (const q of QUEUES) {
    const filter = parseQueueName(q);
    if (!filter) continue;
    const connection = new RedisCtor(env.REDIS_URL as string, { maxRetriesPerRequest: null });
    connection.on('error', (e: Error) => console.error(`[worker:${q}] redis error:`, e.message));
    // Each worker drains ONLY its own (lane, chain) queue: submit workers never
    // wait behind chain-confirmation jobs, and a slow chain only delays itself.
    const w = new Worker(q, async () => { await jobService.drain(20, filter); }, { connection, concurrency: env.WORKER_CONCURRENCY });
    w.on('failed', (_job: unknown, err: Error) => console.error(`[worker:${q}] job failed:`, err.message));
    workers.push(w);
  }
  console.log(`[worker] BullMQ workers started for queues: ${QUEUES.join(', ')} (concurrency=${env.WORKER_CONCURRENCY})`);
  return workers;
}

async function main(): Promise<void> {
  const workers = await startBullWorkers();
  startBackgroundLoops();
  let scanTimer: NodeJS.Timeout | undefined;
  if (env.CHAIN_PROVIDER === 'real') {
    const tick = () => { depositWatcher.scanAll().catch((e) => console.error('[worker] deposit scan failed:', e instanceof Error ? e.message : String(e))); };
    scanTimer = setInterval(tick, Math.max(5, env.DEPOSIT_SCAN_INTERVAL_SEC) * 1000);
    // XRP validated-tx stream is opt-in (XRP_STREAM_ENABLED=true); the poll
    // above remains the gap-fill/backstop either way.
    if (env.XRP_STREAM_ENABLED) { depositWatcher.subscribeXrpStream().catch((e) => console.error('[worker] xrp stream failed:', e instanceof Error ? e.message : String(e))); }
    scanTimer.unref?.();
    setTimeout(tick, 3000).unref?.();
  }
  console.log('[worker] ready (role=worker, queue=%s, redis=%s)', env.JOB_QUEUE ?? (redisEnabled() ? 'bullmq' : 'db'), redisEnabled() ? 'on' : 'off');

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[worker] shutting down:', signal);
    if (scanTimer) clearInterval(scanTimer);
    await depositWatcher.releaseLeadership().catch(() => undefined);
    for (const w of workers) await (w as { close: () => Promise<void> }).close().catch(() => undefined);
    await closeBullQueues().catch(() => undefined);
    await closeRedis().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[worker] failed to start:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
