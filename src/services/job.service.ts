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
    case 'ADVANCE_MIXED_WITHDRAWAL':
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

  async enqueue(type: string, payload: object, dedupeKey?: string) {
    if (dedupeKey) {
      const existing = await prisma.backgroundJob.findFirst({ where: { dedupeKey, status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } }, orderBy: { createdAt: 'asc' } });
      if (existing) return existing; // coalesce watcher rescans / duplicate deliveries
    }
    let job;
    try { job = await prisma.backgroundJob.create({ data: { type, payload: payload as never, dedupeKey } }); }
    catch (e:any) { if (dedupeKey && e?.code === 'P2002') { const ex = await prisma.backgroundJob.findFirst({ where: { dedupeKey, status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } } }); if (ex) return ex; } throw e; }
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
    // Atomic claim with FOR UPDATE SKIP LOCKED: concurrent workers/replicas
    // never contend on the same row (findFirst+updateMany raced and the
    // loser spun). The row is flipped to PROCESSING inside the same tx.
    const claimedRows = await prisma.$queryRaw<Array<{ id: string; type: string; payload: unknown; attempts: number; maxAttempts: number }>>`
      UPDATE "BackgroundJob" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1, "updatedAt" = NOW()
      WHERE "id" = (
        SELECT "id" FROM "BackgroundJob"
        WHERE "status" IN ('PENDING','FAILED') AND "nextAttemptAt" <= NOW()
        ORDER BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      ) RETURNING "id", "type", "payload", "attempts", "maxAttempts"`;
    if (!claimedRows.length) return false;
    const job = { id: claimedRows[0]!.id, type: claimedRows[0]!.type, payload: claimedRows[0]!.payload as Record<string, unknown>, attempts: claimedRows[0]!.attempts - 1, maxAttempts: claimedRows[0]!.maxAttempts };
    const p = job.payload;
    try {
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
        const r = await this.escrow.handleScanTransfer({
          txHash: String(p.txHash),
          network: p.network as Network,
          asset: p.asset as AssetCode,
          toAddress: String(p.toAddress ?? ''),
        }) as { confirming?: boolean } | undefined;
        if (r?.confirming) {
          // Below threshold: the watcher cursor has already passed this
          // block and no rescan will see the tx again. Reschedule THIS
          // transfer promptly (dedupe key coalesces rescans) so it credits
          // the moment confirmations land, instead of waiting for the
          // reconciler sweep. The CONFIRMING row is the durable backstop.
          await prisma.backgroundJob.create({
            data: {
              type: 'DEPOSIT_SCAN_TRANSFER',
              payload: p as never,
              dedupeKey: 'scan:' + String(p.network) + ':' + String(p.txHash),
              nextAttemptAt: new Date(Date.now() + 30_000),
            },
          }).catch((e: any) => { if (e?.code !== 'P2002') throw e; });
        }
      } else if (job.type === 'BROADCAST_WITHDRAWAL') {
        await this.escrow.broadcastWithdrawal(String(p.withdrawalId));
      } else if (job.type === 'ADVANCE_MIXED_WITHDRAWAL') {
        await poolService.advanceMixedWithdrawal(String(p.withdrawalId));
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
      const errMsg = e instanceof Error ? e.message.slice(0, 500) : 'job failed';
      if (dead && job.type === 'BROADCAST_POOL_PAYOUT') {
        // A DEAD payout job must NEVER strand the user debited with no
        // recovery: auto-requeue with backoff up to MIXER_PAYOUT_MAX_REQUEUES
        // times (dedupe key coalesces), and only then park the payout
        // FAILED via failPayout, which reverses the debit exactly once.
        const payoutId = String((job.payload as any)?.payoutId ?? '');
        const requeues = Number((job.payload as any)?.requeues ?? 0);
        const maxRequeues = Math.max(0, env.MIXER_PAYOUT_MAX_REQUEUES ?? 5);
        if (payoutId && requeues < maxRequeues) {
          await prisma.backgroundJob.update({ where: { id: job.id }, data: { status: 'DEAD', lastError: errMsg } });
          await this.enqueue('BROADCAST_POOL_PAYOUT', { payoutId, requeues: requeues + 1 }, 'pool-payout:' + payoutId + ':' + (requeues + 1)).catch(() => undefined);
          // Reschedule the fresh row with backoff so a flapping RPC is not hammered.
          await prisma.backgroundJob.updateMany({ where: { dedupeKey: 'pool-payout:' + payoutId + ':' + (requeues + 1), status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() + Math.min(300000, 5000 * 2 ** requeues)) } });
          return true;
        }
        await prisma.backgroundJob.update({ where: { id: job.id }, data: { status: 'DEAD', lastError: errMsg } });
        if (payoutId) await poolService.failPayout(payoutId, 'payout broadcast job exhausted retries and requeues: ' + errMsg).catch(() => undefined);
        return true;
      }
      await prisma.backgroundJob.update({
        where: { id: job.id },
        data: {
          status: dead ? 'DEAD' : 'FAILED',
          lastError: errMsg,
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

    // Auto-release + stuck withdrawal reconciliation + reorg sweep
    try {
      await this.escrow.reconcileStuck();
    } catch {
      /* non-fatal */
    }
    try { await this.escrow.sweepReorgedDeposits(); } catch { /* non-fatal: next reconcile retries */ }
    // Epoch timer: settle ready mixer epochs on a timer (also every
    // MIXER_EPOCH_SWEEP_SEC below) so QUEUED direct-note payouts never
    // sit waiting for other activity or a staff settle-epoch call.
    try { await poolService.sweepReadyEpochs(); } catch { /* non-fatal */ }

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
  // Dedicated epoch timer (independent of reconcile's 60s cadence): QUEUED
  // payouts settle as soon as delay + distinct-user minimums are met.
  const epochMs = Math.max(0, env.MIXER_EPOCH_SWEEP_SEC) * 1000;
  if (epochMs > 0) {
    const t = setInterval(() => { poolService.sweepReadyEpochs().catch(() => undefined); }, epochMs);
    t.unref?.();
    setTimeout(() => { poolService.sweepReadyEpochs().catch(() => undefined); }, Math.min(epochMs, 5000)).unref?.();
  }
}
