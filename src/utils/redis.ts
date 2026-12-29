import { Redis } from 'ioredis';
import { env } from '../config/env.js';

/**
 * Shared Redis client for rate-limit store + discussion store.
 * BullMQ needs its own connections (maxRetriesPerRequest: null) — see job.service.ts.
 * Returns null when REDIS_URL is unset (single-instance/dev memory mode).
 */
let client: Redis | null = null;

export function redisEnabled(): boolean {
  return Boolean(env.REDIS_URL);
}

export function getRedis(): Redis | null {
  if (!env.REDIS_URL) return null;
  if (!client) {
    client = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableOfflineQueue: true,
      lazyConnect: false,
    });
    client.on('error', (err) => {
      // Never crash money paths on a Redis blip; callers fall back/queue in DB where applicable.
      console.error('[redis] error:', err instanceof Error ? err.message : String(err));
    });
  }
  return client;
}

export async function closeRedis(): Promise<void> {
  if (client) {
    const c = client;
    client = null;
    await c.quit().catch(() => undefined);
  }
}
