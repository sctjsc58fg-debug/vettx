import prisma from '../utils/prisma.js';
import { EscrowService } from './escrow.service.js';
import { poolService } from './pool.service.js';
import { env } from '../config/env.js';
import { redisEnabled } from '../utils/redis.js';
import { Network, AssetCode } from '@prisma/client';

/**
 * Durable jobs. Postgres `BackgroundJob` is the source of truth (status/attempts/nextAttemptAt,
 * DEAD after maxAttempts). When REDIS_URL is set and JOB_QUEUE=bullmq (default), `enqueue` also
 * publishes a BullMQ wake-up on one of four queues (deposits / escrow-release / reconcile / pool);
 * workers consume those queues and call `drain()`, which claims rows atomically
 * (PENDING/FAILED -> PROCESSING via updateMany on id+status), so any number of API/worker
 * replicas can run without double-processing. Workers also poll-drain on an interval as a
 * safety net if Redis/BullMQ is unavailable. Payloads carry idempotency keys
 * (orderId, txHash, withdrawalId, eventId).
 */
export const QUEUES = ['deposits', 'escrow-release', 'reconcile', 'pool'] as const;
export type QueueName = (typeof QUEUES)[number];
export function queueForType(type: string): QueueName {
  switch (type) {
    case 'AUTO_RELEASE_ESCROW':
    case 'BROADCAST_WITHDRAWAL':
      return 'escrow-release';
    case 'RECONCILE_STUCK':
    case 'EXPIRE_ORDERS':
      return 'reconcile';
    case 'BROADCAST_POOL_PAYOUT':
      return 'pool';
    default:
      return 'deposits';
  }
}

let bullQueues: Map<QueueName, import('bullmq').Queue> | null = null;
function bullEnabled(): boolean {
  return redisEnabled() && (env.JOB_QUEUE ?? 'bullmq') === 'bullmq';
}
async function getBullQueues(): Promise<Map<QueueName, import('bullmq').Queue> | null> {
  if (!bullEnabled()) return null;
  if (bullQueues) return bullQueues;
  try {
    const { Queue } = await import('bullmq');
    const RedisCtor = (await import('ioredis')).Redis;
    const connection = new RedisCtor(env.REDIS_URL as string, { maxRetriesPerRequest: null });
    connection.on('error', (e: Error) => console.error('[bullmq] connection error:', e.message));
    bullQueues = new Map(QUEUES.map((q) => [q, new Queue(q, { connection })]));
    return bullQueues;
  } catch (e) {
    console.error('[job] BullMQ unavailable, DB polling only:', e instanceof Error ? e.message : String(e));
    return null;
  }
}
export async function closeBullQueues(): Promise<void> {
  if (bullQueues) {
    for (const q of bullQueues.values()) await q.close().catch(() => undefined);
    bullQueues = null;
  }
}

export class JobService {
  constructor(private escrow = new EscrowService()) {}

  async enqueue(type: string, payload: object) {
    const job = await prisma.backgroundJob.create({ data: { type, payload: payload as never } });
    // Best-effort BullMQ wake-up; DB row + worker polling guarantee eventual delivery.
    const queues = await getBullQueues().catch(() => null);
    const q = queues?.get(queueForType(type));
    if (q) {
      await q.add(type, { dbJobId: job.id, type, ...(payload as Record<string, unknown>) }, {
        jobId: 'db_' + job.id,
        attempts: 1,
        backoff: { type: 'exponential', delay: 2000 },
      }).catch((e) => console.error('[job] BullMQ add failed (DB row retained):', e instanceof Error ? e.message : String(e)));
    }
    return job;
  }

  async processOne(): Promise<boolean> {
    const job = await prisma.backgroundJob.findFirst({
      where: { status: { in: ['PENDING', 'FAILED'] }, nextAttemptAt: { lte: new Date() } },
      orderBy: { createdAt: 'asc' },
    });
    if (!job) return false;
    const claimed = await prisma.backgroundJob.updateMany({
      where: { id: job.id, status: job.status },
      data: { status: 'PROCESSING', attempts: { increment: 1 } },
    });
    if (claimed.count === 0) return true;
    try {
      const p = job.payload as Record<string, unknown>;
      if (job.type === 'PROCESS_DEPOSIT') {
        await this.escrow.processVerifiedDeposit({
          orderId: String(p.orderId),
          txHash: String(p.txHash),
          network: p.network as Network,
          asset: p.asset as AssetCode,
          receivedAmount: String(p.receivedAmount),
          confirmations: Number(p.confirmations ?? 0),
          toAddress: String(p.toAddress ?? ''),
        });
      } else if (job.type === 'PROCESS_TOPUP') {
        await this.escrow.creditTopUp({
          userId: String(p.userId),
          txHash: String(p.txHash),
          network: p.network as Network,
          asset: p.asset as AssetCode,
          receivedAmount: String(p.receivedAmount),
          confirmations: Number(p.confirmations ?? 0),
          toAddress: String(p.toAddress ?? ''),
          intentId: p.intentId ? String(p.intentId) : undefined,
        });
      } else if (job.type === 'DEPOSIT_SCAN_TRANSFER') {
        await this.escrow.handleScanTransfer({
          txHash: String(p.txHash),
          network: p.network as Network,
          asset: p.asset as AssetCode,
          toAddress: String(p.toAddress ?? ''),
        });
      } else if (job.type === 'BROADCAST_WITHDRAWAL') {
        await this.escrow.broadcastWithdrawal(String(p.withdrawalId));
      } else if (job.type === 'BROADCAST_POOL_PAYOUT') {
        await poolService.broadcastPayout(String(p.payoutId));
      } else if (job.type === 'HANDLE_REORG') {
        await this.escrow.handleReorg(String(p.orderId), String(p.txHash));
      } else if (job.type === 'AUTO_RELEASE_ESCROW') {
        await this.escrow.autoReleaseOrder(String(p.orderId));
      } else if (job.type === 'RECONCILE_STUCK') {
        await this.escrow.reconcileStuck();
      } else if (job.type === 'EXPIRE_ORDERS') {
        /* sweep handled by reconcile() */
      }
      await prisma.backgroundJob.update({ where: { id: job.id }, data: { status: 'DONE' } });
      if (p.eventId) {
        await prisma.webhookEvent.updateMany({
          where: { provider: String(p.provider ?? ''), eventId: String(p.eventId) },
          data: { status: 'PROCESSED' },
        });
      }
      return true;
    } catch (e) {
      const attempts = job.attempts + 1;
      const dead = attempts >= (job.maxAttempts ?? 5);
      await prisma.backgroundJob.update({
        where: { id: job.id },
        data: {
          status: dead ? 'DEAD' : 'FAILED',
          lastError: e instanceof Error ? e.message.slice(0, 500) : 'job failed',
          nextAttemptAt: new Date(Date.now() + Math.min(60000, 1000 * 2 ** attempts)),
        },
      });
      return true;
    }
  }

  async drain(max = 20) {
    let n = 0;
    while (n < max && (await this.processOne())) n++;
    return n;
  }

  async reconcile() {
    // Expire stale awaiting orders
    const stale = await prisma.order.findMany({
      where: {
        status: { in: ['AWAITING_DEPOSIT', 'AWAITING_PAYMENT_DETAILS'] },
        depositExpiresAt: { lt: new Date() },
      },
      orderBy: { depositExpiresAt: 'asc' },
      take: 500,
    });
    for (const o of stale) await this.escrow.expireOrder(o.id);

    // Auto-release + stuck withdrawal reconciliation
    try {
      await this.escrow.reconcileStuck();
    } catch {
      /* non-fatal */
    }

    return stale.length;
  }
}

export const jobService = new JobService();

let loopsStarted = false;
/**
 * Start in-process polling loops. Call from the API server (role api/all) and from the
 * dedicated worker (role worker). Not started automatically on import so tests/importers
 * control processing explicitly and test processes don't race the API's worker.
 */
export function startBackgroundLoops(): void {
  if (loopsStarted) return;
  loopsStarted = true;
  setInterval(() => {
    jobService.drain(10).catch(() => undefined);
  }, 2000).unref?.();
  setInterval(() => {
    jobService.reconcile().catch(() => undefined);
  }, 60_000).unref?.();
}
