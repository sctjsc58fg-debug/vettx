import prisma from '../utils/prisma.js';
import { EscrowService } from './escrow.service.js';
import { poolService } from './pool.service.js';
import { env } from '../config/env.js';
import { redisEnabled } from '../utils/redis.js';
import { Network, AssetCode, JobStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * Durable jobs. Postgres `BackgroundJob` is the source of truth (status/attempts/nextAttemptAt,
 * DEAD after maxAttempts). When REDIS_URL is set and JOB_QUEUE=bullmq (default), `enqueue` also
 * publishes a BullMQ wake-up on the job's per-lane, per-chain queue (see JobLane / QUEUES below);
 * workers consume those queues and call `drain()`, which claims rows atomically
 * (PENDING/FAILED -> PROCESSING via updateMany on id+status), so any number of API/worker
 * replicas can run without double-processing. Workers also poll-drain on an interval as a
 * safety net if Redis/BullMQ is unavailable. Payloads carry idempotency keys
 * (orderId, txHash, withdrawalId, eventId).
 */
/**
 * Job lanes:
 *  - submit:  broadcasting/sending work and maintenance sweeps. Never waits on
 *             chain confirmations, so slow confirmations cannot delay sends.
 *  - confirm: verifying/crediting deposits and polling until confirmations land.
 * Each lane is split into per-chain queues (`submit-ethereum`,
 * `confirm-bitcoin`, ...) plus `<lane>-general` for jobs without a chain.
 */
export type JobLane = 'submit' | 'confirm';
export const JOB_LANES: readonly JobLane[] = ['submit', 'confirm'];
/** Chain queue keys: lowercase network names with underscores as hyphens. */
export const CHAIN_QUEUE_KEYS = ['sepolia', 'ethereum', 'bsc', 'solana', 'solana-devnet', 'bitcoin', 'tron', 'xrp', 'monero'] as const;
export type QueueName = `${JobLane}-${'general' | (typeof CHAIN_QUEUE_KEYS)[number]}`;
export const QUEUES: readonly QueueName[] = JOB_LANES.flatMap((lane) =>
  (['general', ...CHAIN_QUEUE_KEYS] as const).map((chain) => `${lane}-${chain}` as QueueName),
);
const VALID_NETWORKS = new Set(Object.values(Network) as string[]);

export function laneForType(type: string): JobLane {
  switch (type) {
    case 'PROCESS_DEPOSIT':
    case 'PROCESS_TOPUP':
    case 'DEPOSIT_SCAN_TRANSFER':
      return 'confirm';
    default:
      return 'submit';
  }
}
/** Normalize a payload network to a known Network value (or null for general). */
export function normalizeJobNetwork(network: unknown): Network | null {
  if (typeof network !== 'string') return null;
  const up = network.toUpperCase();
  return VALID_NETWORKS.has(up) ? (up as Network) : null;
}
export function queueNameFor(lane: JobLane, network?: string | null): QueueName {
  const n = normalizeJobNetwork(network);
  const key = n ? n.toLowerCase().replace(/_/g, '-') : 'general';
  return `${lane}-${key}` as QueueName;
}
export function queueForType(type: string, network?: string | null): QueueName {
  return queueNameFor(laneForType(type), network);
}
/** Parse a queue name back into the claim filter for its worker. */
export function parseQueueName(q: string): { lane: JobLane; network: Network | null } | null {
  const m = /^(submit|confirm)-(.+)$/.exec(q);
  if (!m) return null;
  const lane = m[1] as JobLane;
  const chain = m[2]!;
  if (chain === 'general') return { lane, network: null };
  const net = normalizeJobNetwork(chain.replace(/-/g, '_'));
  return net ? { lane, network: net } : null;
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

let lastReclaimAt = 0;

/** Dedupe keys whose work is terminal once DONE (rescans/payout/mixed advance are idempotent). */
function dedupeIncludesDone(dedupeKey?: string): boolean {
  return !!dedupeKey && (dedupeKey.startsWith('scan:') || dedupeKey.startsWith('pool-payout:') || dedupeKey.startsWith('mixed-advance:'));
}

export class JobService {
  private staleOrderCursor?: string;
  private lastPurgeAt = 0;
  private readonly reconcileHolder = ('reconcile:' + hostname() + ':' + process.pid + ':' + randomUUID()).slice(0, 200);
  constructor(private escrow = new EscrowService()) {}

  /** Single reconciler across API/worker replicas (DB lease, fail-closed). */
  async acquireReconcileLease(ttlSec: number): Promise<boolean> {
    const ttl = Math.max(30, Math.floor(ttlSec));
    try {
      const rows = await prisma.$queryRaw<Array<{ holder: string }>>(Prisma.sql`
        INSERT INTO "WatcherLeader" ("id", "holder", "expiresAt", "updatedAt")
        VALUES (${'reconcile'}, ${this.reconcileHolder}, NOW() + (${ttl} * INTERVAL '1 second'), NOW())
        ON CONFLICT ("id") DO UPDATE
          SET "holder" = EXCLUDED."holder", "expiresAt" = EXCLUDED."expiresAt", "updatedAt" = NOW()
          WHERE "WatcherLeader"."expiresAt" < NOW() OR "WatcherLeader"."holder" = EXCLUDED."holder"
        RETURNING "holder"`);
      return rows.length > 0 && rows[0]?.holder === this.reconcileHolder;
    } catch { return false; }
  }

  /** How long a row may stay PROCESSING before its worker is presumed crashed. */
  private processingLeaseMs(): number {
    return Math.max(60_000, env.JOB_PROCESSING_LEASE_MINUTES * 60_000);
  }

  async enqueue(type: string, payload: object, dedupeKey?: string) {
    const lane = laneForType(type);
    const network = normalizeJobNetwork((payload as { network?: unknown } | null)?.network);
    if (dedupeKey) {
      // Terminal idempotent jobs (rescan hits, payout broadcasts, mixed advances)
      // must also deduplicate after DONE; otherwise every scan re-queues and
      // re-verifies old transactions forever. Non-terminal keys keep retrying.
      const dedupeStatuses: JobStatus[] = ['PENDING', 'PROCESSING', 'FAILED'];
      if (dedupeIncludesDone(dedupeKey)) dedupeStatuses.push('DONE');
      let existing = await prisma.backgroundJob.findFirst({ where: { dedupeKey, status: { in: dedupeStatuses } }, orderBy: { createdAt: 'asc' } });
      if (existing && existing.status === 'PROCESSING' && existing.updatedAt.getTime() < Date.now() - this.processingLeaseMs()) {
        // The previous worker crashed or stalled mid-job. Reclaim it instead of
        // coalescing onto a dead PROCESSING row forever (that row is never
        // claimable by processOne and blocked this dedupe key indefinitely).
        await this.reclaimStaleProcessing().catch(() => 0);
        existing = await prisma.backgroundJob.findFirst({ where: { dedupeKey, status: { in: dedupeStatuses } }, orderBy: { createdAt: 'asc' } });
      }
      if (existing) return existing; // coalesce watcher rescans / duplicate deliveries
    }
    let job;
    try { job = await prisma.backgroundJob.create({ data: { type, payload: payload as never, dedupeKey, lane, network } }); }
    catch (e:any) {
      if (dedupeKey && e?.code === 'P2002') {
        const dedupeStatuses: JobStatus[] = ['PENDING', 'PROCESSING', 'FAILED'];
        if (dedupeIncludesDone(dedupeKey)) dedupeStatuses.push('DONE');
        const ex = await prisma.backgroundJob.findFirst({ where: { dedupeKey, status: { in: dedupeStatuses } } });
        if (ex) return ex;
      }
      throw e;
    }
    // Best-effort BullMQ wake-up; DB row + worker polling guarantee eventual delivery.
    const queues = await getBullQueues().catch(() => null);
    const q = queues?.get(queueForType(type, network));
    if (q) {
      await q.add(type, { dbJobId: job.id, type, ...(payload as Record<string, unknown>) }, {
        jobId: 'db_' + job.id,
        attempts: 1,
        backoff: { type: 'exponential', delay: 2000 },
      }).catch((e) => console.error('[job] BullMQ add failed (DB row retained):', e instanceof Error ? e.message : String(e)));
    }
    return job;
  }

  /**
   * Claim and run one due job. With a filter, only jobs in that lane (and
   * chain, when network is given; null = jobs with no chain) are eligible, so
   * each per-chain BullMQ worker claims only its own queue's work and one slow
   * chain's confirmation jobs cannot block submits or other chains.
   */
  async processOne(filter?: { lane?: JobLane; network?: Network | null }): Promise<boolean> {
    // Atomic claim with FOR UPDATE SKIP LOCKED: concurrent workers/replicas
    // never contend on the same row (findFirst+updateMany raced and the
    // loser spun). The row is flipped to PROCESSING inside the same tx.
    const conds: Prisma.Sql[] = [Prisma.sql`"status" IN ('PENDING','FAILED') AND "nextAttemptAt" <= NOW()`];
    if (filter?.lane) conds.push(Prisma.sql`"lane" = ${filter.lane}`);
    if (filter && filter.network !== undefined) {
      conds.push(filter.network === null
        ? Prisma.sql`"network" IS NULL`
        : Prisma.sql`"network" = CAST(${filter.network} AS "Network")`);
    }
    const claimedRows = await prisma.$queryRaw<Array<{ id: string; type: string; payload: unknown; attempts: number; maxAttempts: number }>>(Prisma.sql`
      UPDATE "BackgroundJob" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1, "updatedAt" = NOW()
      WHERE "id" = (
        SELECT "id" FROM "BackgroundJob"
        WHERE ${Prisma.join(conds, ' AND ')}
        ORDER BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      ) RETURNING "id", "type", "payload", "attempts", "maxAttempts"`);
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
          outputIndex: p.outputIndex !== undefined && p.outputIndex !== null ? Number(p.outputIndex) : undefined,
          intentId: p.intentId ? String(p.intentId) : undefined,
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
          outputIndex: p.outputIndex !== undefined && p.outputIndex !== null ? Number(p.outputIndex) : undefined,
        });
      } else if (job.type === 'DEPOSIT_SCAN_TRANSFER') {
        const r = await this.escrow.handleScanTransfer({
          txHash: String(p.txHash),
          network: p.network as Network,
          asset: p.asset as AssetCode,
          toAddress: String(p.toAddress ?? ''),
          orderId: p.orderId ? String(p.orderId) : undefined,
          outputIndex: p.outputIndex !== undefined && p.outputIndex !== null ? Number(p.outputIndex) : undefined,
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
              lane: 'confirm',
              network: normalizeJobNetwork(p.network),
              payload: p as never,
              dedupeKey: 'scan:' + String(p.network) + ':' + String(p.txHash) + ':' + String(p.toAddress ?? '').toLowerCase() + ':' + String(p.outputIndex ?? ''),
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
        await this.escrow.handleReorg(p.orderId ? String(p.orderId) : '', String(p.txHash), p.intentId ? String(p.intentId) : undefined);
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
      if (dead) {
        await this.handleDeadJob(job, errMsg);
        return true;
      }
      await prisma.backgroundJob.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          lastError: errMsg,
          nextAttemptAt: new Date(Date.now() + Math.min(60000, 1000 * 2 ** attempts)),
        },
      });
      return true;
    }
  }

  /**
   * Terminal handling for a job that ran out of attempts (failed or whose
   * worker died while PROCESSING). Shared by processOne's catch path and the
   * stale-PROCESSING reclaimer.
   *
   * A DEAD payout job must NEVER strand the user debited with no recovery:
   * auto-requeue with backoff up to MIXER_PAYOUT_MAX_REQUEUES times, then ask
   * failPayout to settle it. failPayout is PROOF-GATED: it fails + refunds
   * (note restored, pool debit reversed, tallies restored / parent reversed)
   * ONLY when the broadcast is positively proven never sent; an UNKNOWN
   * outcome or a recorded txHash stays BROADCAST with the debit claimed for
   * reconcileBroadcastPayouts / operator resolution -- never auto-refunded.
   *
   * The status transition is conditional on the row still being live so two
   * callers (e.g. a late worker error and the reclaimer) can never both book
   * the requeue / failPayout side effects.
   */
  private async handleDeadJob(job: { id: string; type: string; payload: unknown }, errMsg: string): Promise<boolean> {
    const live = { id: job.id, status: { in: ['PENDING', 'PROCESSING', 'FAILED'] as JobStatus[] } };
    if (job.type === 'BROADCAST_POOL_PAYOUT') {
      const p = (job.payload ?? {}) as Record<string, unknown>;
      const payoutId = String(p.payoutId ?? '');
      const requeues = Number(p.requeues ?? 0);
      const maxRequeues = Math.max(0, env.MIXER_PAYOUT_MAX_REQUEUES ?? 5);
      if (payoutId && requeues < maxRequeues) {
        const flipped = await prisma.backgroundJob.updateMany({ where: live, data: { status: 'DEAD', lastError: errMsg } });
        if (flipped.count === 0) return false;
        await this.enqueue('BROADCAST_POOL_PAYOUT', { payoutId, requeues: requeues + 1, ...(p.network ? { network: p.network } : {}) }, 'pool-payout:' + payoutId + ':' + (requeues + 1)).catch(() => undefined);
        // Reschedule the fresh row with backoff so a flapping RPC is not hammered.
        await prisma.backgroundJob.updateMany({ where: { dedupeKey: 'pool-payout:' + payoutId + ':' + (requeues + 1), status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() + Math.min(300000, 5000 * 2 ** requeues)) } });
        return true;
      }
      const flipped = await prisma.backgroundJob.updateMany({ where: live, data: { status: 'DEAD', lastError: errMsg } });
      if (flipped.count === 0) return false;
      if (payoutId) await poolService.failPayout(payoutId, 'payout broadcast job exhausted retries and requeues: ' + errMsg).catch(() => undefined);
      return true;
    }
    const flipped = await prisma.backgroundJob.updateMany({ where: { id: job.id, status: { in: ['PENDING', 'PROCESSING'] } }, data: { status: 'DEAD', lastError: errMsg } });
    return flipped.count === 1;
  }

  /**
   * Reclaim rows stuck in PROCESSING whose worker crashed/stalled (lease
   * expired; claim stamps updatedAt). Without this a crashed worker leaves the
   * row PROCESSING forever: processOne only claims PENDING/FAILED, and enqueue
   * with the same dedupeKey coalesced onto the dead row, so deposits/payouts
   * stalled permanently.
   *
   * Each reclaimed row is conditionally re-claimed (status still PROCESSING),
   * so concurrent reclaimers never act twice:
   *   - attempts < maxAttempts -> FAILED, nextAttemptAt NOW (worker retries);
   *   - attempts >= maxAttempts -> handleDeadJob (DEAD + payout requeue/fail).
   */
  async reclaimStaleProcessing(): Promise<number> {
    const cutoff = new Date(Date.now() - this.processingLeaseMs());
    const stale = await prisma.backgroundJob.findMany({
      where: { status: 'PROCESSING', updatedAt: { lt: cutoff } },
      orderBy: { updatedAt: 'asc' },
      take: 100,
      select: { id: true, type: true, payload: true, attempts: true, maxAttempts: true, updatedAt: true },
    });
    let n = 0;
    for (const row of stale) {
      const why = 'worker crashed or stalled while PROCESSING (lease ' + env.JOB_PROCESSING_LEASE_MINUTES + 'm expired)';
      if (row.attempts >= (row.maxAttempts ?? 5)) {
        // handleDeadJob flips the row conditionally (status still live); it
        // returns false if another reclaimer/worker already handled it.
        if (await this.handleDeadJob(row, why + ' with all ' + row.maxAttempts + ' attempts spent')) n++;
      }
      else {
        const flipped = await prisma.backgroundJob.updateMany({
          where: { id: row.id, status: 'PROCESSING', updatedAt: row.updatedAt },
          data: { status: 'FAILED', lastError: why + '; re-queued for retry', nextAttemptAt: new Date() },
        });
        if (flipped.count === 1) n++;
      }
    }
    return n;
  }

  /**
   * Delete old terminal BackgroundJob rows (DONE/DEAD) so the queue table does
   * not grow without bound. PENDING/PROCESSING/FAILED rows are never touched.
   * Throttled to once per hour and called by the reconcile leader, so only one
   * replica runs it. Recent DONE rows keep their dedupe keys for the retention
   * window; ledger/payout idempotency remains the authoritative guard.
   */
  async purgeOldJobs(now = Date.now()): Promise<number> {
    const days = env.JOB_RETENTION_DAYS;
    if (!days || days <= 0) return 0;
    if (now - this.lastPurgeAt < 60 * 60_000) return 0;
    const cutoff = new Date(now - days * 24 * 60 * 60 * 1000);
    const res = await prisma.backgroundJob.deleteMany({
      where: { status: { in: ['DONE', 'DEAD'] }, updatedAt: { lt: cutoff } },
    });
    this.lastPurgeAt = now;
    return res.count;
  }

  async drain(max = 20, filter?: { lane?: JobLane; network?: Network | null }) {
    // Safety net: reclaim crashed workers' PROCESSING rows even if the
    // reconciler is not running (throttled; the lease is minutes long).
    if (Date.now() - lastReclaimAt > 30_000) {
      lastReclaimAt = Date.now();
      await this.reclaimStaleProcessing().catch(() => 0);
    }
    let n = 0;
    while (n < max && (await this.processOne(filter))) n++;
    return n;
  }

  async reconcile() {
    // Reclaim jobs whose worker died while PROCESSING (stale lease) so their
    // dedupe keys stop blocking re-enqueue and the work retries.
    try { await this.reclaimStaleProcessing(); } catch { /* non-fatal */ }
    // Purge old terminal rows (DONE/DEAD) so the queue table stays bounded.
    try { await this.purgeOldJobs(); } catch { /* non-fatal: next reconcile retries */ }
    // Expire stale awaiting orders. Rotate with a keyset cursor so rows whose
    // expiry keeps failing cannot fill the 500-row batch and starve newer ones.
    const staleWhere = {
      status: { in: ['AWAITING_DEPOSIT', 'AWAITING_PAYMENT_DETAILS'] },
      depositExpiresAt: { lt: new Date() },
    } satisfies Prisma.OrderWhereInput;
    let stale = await prisma.order.findMany({
      where: { ...staleWhere, ...(this.staleOrderCursor ? { id: { gt: this.staleOrderCursor } } : {}) },
      orderBy: { id: 'asc' },
      take: 500,
    });
    if (!stale.length && this.staleOrderCursor) {
      this.staleOrderCursor = undefined;
      stale = await prisma.order.findMany({ where: staleWhere, orderBy: { id: 'asc' }, take: 500 });
    }
    this.staleOrderCursor = stale.length >= 500 ? stale[stale.length - 1]!.id : undefined;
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
    // Pool payouts stuck in BROADCAST (UNKNOWN broadcast outcome or a hash not
    // yet verifiable): confirm only what is proven on-chain, fail + refund
    // ONLY what is proven never sent; anything unknown stays claimed.
    try { await poolService.reconcileBroadcastPayouts(); } catch { /* non-fatal */ }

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
  // Separate DB-poll loops per lane so a slow confirmation job never delays
  // submit (broadcast/send) work when Redis/BullMQ is off. With BullMQ on, the
  // per-(lane, chain) workers in worker.ts provide the parallelism; this is
  // the delivery safety net.
  for (const lane of JOB_LANES) {
    setInterval(() => {
      jobService.drain(10, { lane }).catch(() => undefined);
    }, 2000).unref?.();
  }
  // Reconcile cadence honours RECONCILE_INTERVAL_SEC and runs on a single
  // leader replica via a DB lease (TTL > interval); other replicas skip the
  // tick, so N workers no longer duplicate every sweep every minute.
  const reconcileSec = Math.max(10, env.RECONCILE_INTERVAL_SEC);
  const reconcileIntervalMs = reconcileSec * 1000;
  const reconcileLeaseTtlSec = reconcileSec * 2 + 60;
  setInterval(() => {
    void (async () => {
      try {
        if (!(await jobService.acquireReconcileLease(reconcileLeaseTtlSec))) return;
        await jobService.reconcile();
      } catch { /* next tick retries */ }
    })();
  }, reconcileIntervalMs).unref?.();
  // Dedicated epoch timer (independent of reconcile's 60s cadence): QUEUED
  // payouts settle as soon as delay + distinct-user minimums are met.
  const epochMs = Math.max(0, env.MIXER_EPOCH_SWEEP_SEC) * 1000;
  if (epochMs > 0) {
    const t = setInterval(() => { poolService.sweepReadyEpochs().catch(() => undefined); }, epochMs);
    t.unref?.();
    setTimeout(() => { poolService.sweepReadyEpochs().catch(() => undefined); }, Math.min(epochMs, 5000)).unref?.();
  }
}
