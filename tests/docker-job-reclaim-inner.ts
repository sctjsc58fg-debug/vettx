// Live regression (tsx in dev image, real Postgres, app containers stopped so
// only this process drives the queue):
//   A BackgroundJob claimed PROCESSING by a worker that then crashed stayed
//   PROCESSING forever: processOne never claims it and enqueue's dedupe
//   coalesced onto it. Verifies:
//   1. a stale PROCESSING row is reclaimed to FAILED (nextAttemptAt now) and
//      then processed to DONE;
//   2. enqueue() with the same dedupeKey does NOT coalesce onto a stale
//      PROCESSING row (it reclaims and returns a retryable row);
//   3. a fresh PROCESSING row (within the lease) is left alone;
//   4. a stale PROCESSING row with all attempts spent becomes DEAD;
//   5. a stale DEAD-exhausted payout job is requeued with backoff, not lost.
import { PrismaClient } from '@prisma/client';
import { jobService } from '../src/services/job.service.js';

const prisma = new PrismaClient({ log: ['error'] });
let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) console.log('PASS: ' + name);
  else { failed++; console.log('FAIL: ' + name + (detail ? ' :: ' + String(detail).slice(0, 400) : '')); }
}
const old = (min: number) => new Date(Date.now() - min * 60_000);
try {
  // 1) stale PROCESSING -> FAILED -> processed DONE
  const a = await prisma.backgroundJob.create({ data: { type: 'EXPIRE_ORDERS', payload: {}, attempts: 1, maxAttempts: 5 } });
  await prisma.backgroundJob.update({ where: { id: a.id }, data: { status: 'PROCESSING', updatedAt: old(30) } });
  const n1 = await jobService.reclaimStaleProcessing();
  const a1 = await prisma.backgroundJob.findUnique({ where: { id: a.id }, select: { status: true, lastError: true, nextAttemptAt: true } });
  check('stale PROCESSING row reclaimed to FAILED', n1 >= 1 && a1?.status === 'FAILED', JSON.stringify(a1));
  check('reclaimed row is due now for retry', !!a1 && a1.nextAttemptAt.getTime() <= Date.now() + 1000, String(a1?.nextAttemptAt));
  const processed = await jobService.processOne();
  const a2 = await prisma.backgroundJob.findUnique({ where: { id: a.id }, select: { status: true } });
  check('reclaimed row is then processed to DONE', processed === true && a2?.status === 'DONE', JSON.stringify(a2));

  // 2) enqueue dedupe does not wedge on a stale PROCESSING row
  const key = 'test-stale-dedupe-' + Date.now();
  const b = await jobService.enqueue('EXPIRE_ORDERS', {}, key);
  await prisma.backgroundJob.update({ where: { id: b.id }, data: { status: 'PROCESSING', updatedAt: old(30) } });
  const again = await jobService.enqueue('EXPIRE_ORDERS', {}, key);
  const bAfter = await prisma.backgroundJob.findUnique({ where: { id: b.id }, select: { status: true } });
  check('enqueue recovers a stale PROCESSING dedupe match (not left PROCESSING)', again.id === b.id && bAfter?.status === 'FAILED', 'again=' + again.id + ' status=' + JSON.stringify(bAfter));
  await prisma.backgroundJob.update({ where: { id: b.id }, data: { status: 'DONE' } });

  // 3) a fresh PROCESSING row is left alone
  const c = await prisma.backgroundJob.create({ data: { type: 'EXPIRE_ORDERS', payload: {}, attempts: 1, maxAttempts: 5 } });
  await prisma.backgroundJob.update({ where: { id: c.id }, data: { status: 'PROCESSING', updatedAt: new Date() } });
  await jobService.reclaimStaleProcessing();
  const c1 = await prisma.backgroundJob.findUnique({ where: { id: c.id }, select: { status: true } });
  check('fresh PROCESSING row within lease is not reclaimed', c1?.status === 'PROCESSING', JSON.stringify(c1));
  await prisma.backgroundJob.update({ where: { id: c.id }, data: { status: 'DONE' } });

  // 4) stale PROCESSING with all attempts spent -> DEAD
  const d = await prisma.backgroundJob.create({ data: { type: 'EXPIRE_ORDERS', payload: {}, attempts: 5, maxAttempts: 5 } });
  await prisma.backgroundJob.update({ where: { id: d.id }, data: { status: 'PROCESSING', updatedAt: old(30) } });
  await jobService.reclaimStaleProcessing();
  const d1 = await prisma.backgroundJob.findUnique({ where: { id: d.id }, select: { status: true, lastError: true } });
  check('exhausted stale PROCESSING row becomes DEAD', d1?.status === 'DEAD', JSON.stringify(d1));

  // 5) exhausted stale payout job is requeued (requeues < max) rather than lost
  const payoutId = 'test-payout-' + Date.now();
  const e = await prisma.backgroundJob.create({ data: { type: 'BROADCAST_POOL_PAYOUT', payload: { payoutId, requeues: 0 }, dedupeKey: 'pool-payout:' + payoutId + ':0', attempts: 5, maxAttempts: 5 } });
  await prisma.backgroundJob.update({ where: { id: e.id }, data: { status: 'PROCESSING', updatedAt: old(30) } });
  await jobService.reclaimStaleProcessing();
  const e1 = await prisma.backgroundJob.findUnique({ where: { id: e.id }, select: { status: true } });
  const e2 = await prisma.backgroundJob.findFirst({ where: { dedupeKey: 'pool-payout:' + payoutId + ':1' }, select: { status: true } });
  check('exhausted stale payout job is parked DEAD and requeued once', e1?.status === 'DEAD' && !!e2, 'old=' + JSON.stringify(e1) + ' new=' + JSON.stringify(e2));
} catch (err) {
  failed++;
  console.log('ERROR: ' + (err instanceof Error ? err.stack || err.message : String(err)));
} finally {
  await prisma.$disconnect();
}
console.log(failed ? 'JOB RECLAIM CHECKS FAILED' : 'ALL JOB RECLAIM CHECKS PASSED');
process.exit(failed ? 1 : 0);
