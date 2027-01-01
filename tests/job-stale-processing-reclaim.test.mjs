// Regression: a BackgroundJob whose worker crashed after claiming it stayed
// PROCESSING forever. processOne only claims PENDING/FAILED, and enqueue with
// the same dedupeKey coalesced onto the dead PROCESSING row, so deposits and
// payouts stalled permanently.
// Fix invariants:
//   - PROCESSING rows carry a lease (JOB_PROCESSING_LEASE_MINUTES); stale ones
//     are reclaimed to FAILED + nextAttemptAt NOW (retry) or DEAD once
//     attempts are spent (sharing the payout requeue/failPayout dead handling);
//   - reclaim is conditional (status still PROCESSING) so concurrent reclaimers
//     cannot act twice;
//   - it runs from drain() (throttled), reconcile(), and enqueue() when the
//     dedupe match is a stale PROCESSING row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const jobs = readFileSync(new URL('../src/services/job.service.ts', import.meta.url), 'utf8');
const envSrc = readFileSync(new URL('../src/config/env.ts', import.meta.url), 'utf8');

const fn = (src, start, end) => {
  const s = src.indexOf(start);
  assert.ok(s >= 0, 'missing ' + start);
  const e = src.indexOf(end, s + start.length);
  assert.ok(e > s, 'missing end marker ' + end);
  return src.slice(s, e);
};

test('lease is configurable and bounded', () => {
  assert.ok(envSrc.includes('JOB_PROCESSING_LEASE_MINUTES: z.coerce.number().int().min(1).max(1440).default(10)'), 'env lease setting present');
  const body = fn(jobs, 'private processingLeaseMs()', 'async enqueue(');
  assert.ok(body.includes('env.JOB_PROCESSING_LEASE_MINUTES * 60_000'), 'lease derives from env');
  assert.ok(body.includes('Math.max(60_000,'), 'lease has a floor');
});

test('reclaimStaleProcessing only touches stale PROCESSING rows, conditionally', () => {
  const body = fn(jobs, 'async reclaimStaleProcessing()', 'async reconcile()');
  assert.ok(body.includes("where: { status: 'PROCESSING', updatedAt: { lt: cutoff } }"), 'only PROCESSING rows past the lease');
  assert.ok(body.includes('const cutoff = new Date(Date.now() - this.processingLeaseMs());'), 'cutoff from the lease');
  // Retry path: conditional on the row still being PROCESSING at the same updatedAt.
  assert.ok(body.includes("where: { id: row.id, status: 'PROCESSING', updatedAt: row.updatedAt }"), 'conditional reclaim (no double act)');
  assert.ok(body.includes("status: 'FAILED', lastError: why + '; re-queued for retry', nextAttemptAt: new Date()"), 'requeues for immediate retry');
  // Exhausted path goes through the shared dead-job handler.
  assert.ok(body.includes('if (row.attempts >= (row.maxAttempts ?? 5))'), 'attempts exhausted -> dead handling');
  assert.ok(body.includes('await this.handleDeadJob(row,'), 'uses shared dead-job handling');
});

test('dead-job handling is shared and still proof-gated for payouts', () => {
  const body = fn(jobs, 'private async handleDeadJob(', 'async reclaimStaleProcessing()');
  assert.ok(body.includes('const flipped = await prisma.backgroundJob.updateMany({ where: live,'), 'conditional DEAD flip');
  assert.ok(body.includes('if (flipped.count === 0) return false;'), 'only the winner books side effects');
  assert.ok(body.includes("await this.enqueue('BROADCAST_POOL_PAYOUT', { payoutId, requeues: requeues + 1,"), 'payout requeue preserved');
  assert.ok(body.includes('...(p.network ? { network: p.network } : {})'), 'requeued payout keeps its chain for queue routing');
  assert.ok(body.includes('await poolService.failPayout(payoutId,'), 'payout failPayout preserved');
  const catchBlock = fn(jobs, '} catch (e) {', 'Terminal handling for a job that ran out of attempts');
  assert.ok(catchBlock.includes('await this.handleDeadJob(job, errMsg);'), 'catch path uses the shared dead handler');
  assert.ok(!catchBlock.includes('failPayout('), 'catch path no longer duplicates payout logic');
  assert.ok(!catchBlock.includes('MIXER_PAYOUT_MAX_REQUEUES'), 'catch path no longer duplicates payout requeue logic');
});

test('reclaim runs from drain (throttled), reconcile, and stale enqueue dedupe', () => {
  const drain = fn(jobs, 'async drain(max = 20,', 'async reconcile()');
  assert.ok(drain.includes('await this.reclaimStaleProcessing()'), 'drain reclaims');
  assert.ok(drain.includes('Date.now() - lastReclaimAt > 30_000'), 'drain reclaim is throttled');
  const rec = fn(jobs, 'async reconcile()', 'export const jobService');
  assert.ok(rec.includes('await this.reclaimStaleProcessing()'), 'reconcile reclaims');
  const enq = fn(jobs, 'async enqueue(', 'async processOne(');
  assert.ok(enq.includes("existing.status === 'PROCESSING' && existing.updatedAt.getTime() < Date.now() - this.processingLeaseMs()"), 'enqueue detects a stale PROCESSING dedupe match');
  assert.ok(enq.includes('await this.reclaimStaleProcessing()'), 'enqueue reclaims before coalescing');
});
