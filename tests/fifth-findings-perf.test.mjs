// Lot 5 performance regressions:
//  - DONE idempotent jobs (rescan/payout/mixed advance) keep deduplicating;
//  - account-based deposit scanners paginate past their first small page;
//  - epoch settlement claims the whole queue in one atomic update with a
//    larger transaction timeout;
//  - signer broadcasts return after submit instead of waiting for confirmation;
//  - reconcile honours RECONCILE_INTERVAL_SEC and runs on one DB-lease leader;
//  - fixed-size repair batches rotate so unresolved rows cannot starve newer ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const jobs = read('src/services/job.service.ts');
const watcher = read('src/services/watcher.service.ts');
const pool = read('src/services/pool.service.ts');
const escrow = read('src/services/escrow.service.ts');
const envSrc = read('src/config/env.ts');
const chains = read('src/signer/chains.ts');
const signerClient = read('src/utils/signerClient.ts');

const fn = (src, start, end) => {
  const s = src.indexOf(start);
  assert.ok(s >= 0, 'missing start: ' + start);
  const e = src.indexOf(end, s + start.length);
  assert.ok(e > s, 'missing end: ' + end);
  return src.slice(s, e);
};

test('scanner pagination and signer timeout settings exist with safe defaults', () => {
  assert.match(envSrc, /DEPOSIT_SCAN_TX_PAGE_SIZE: z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.max\(1000\)\.default\(100\)/);
  assert.match(envSrc, /DEPOSIT_SCAN_MAX_TX_PAGES: z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.max\(100\)\.default\(20\)/);
  assert.match(envSrc, /SIGNER_HTTP_TIMEOUT_MS: z\.coerce\.number\(\)\.int\(\)\.min\(1000\)\.max\(600000\)\.default\(60000\)/);
});

test('enqueue keeps deduplicating terminal idempotent jobs after DONE', () => {
  const helper = fn(jobs, 'function dedupeIncludesDone(', 'export class JobService');
  assert.ok(helper.includes("dedupeKey.startsWith('scan:')"));
  assert.ok(helper.includes("dedupeKey.startsWith('pool-payout:')"));
  assert.ok(helper.includes("dedupeKey.startsWith('mixed-advance:')"));
  const body = fn(jobs, 'async enqueue(', 'async processOne(');
  assert.ok(body.includes("const dedupeStatuses: JobStatus[] = ['PENDING', 'PROCESSING', 'FAILED'];"));
  assert.ok(body.includes("if (dedupeIncludesDone(dedupeKey)) dedupeStatuses.push('DONE');"));
  assert.ok(body.includes('status: { in: dedupeStatuses }'));
  assert.ok(!body.includes("status: { in: ['PENDING', 'PROCESSING', 'FAILED'] }"));
});

test('Solana, XRP, TRON and BTC scanners paginate instead of reading only the latest 20', () => {
  const sol = fn(watcher, 'async scanSolana(', 'async scanBtc(');
  const btc = fn(watcher, 'async scanBtc(', 'async subscribeXrpStream(');
  const xrp = fn(watcher, 'async scanXrp(', 'async scanXmr(');
  const tron = fn(watcher, 'async scanTron(', 'export const depositWatcher');
  assert.ok(sol.includes('before') && sol.includes('txPageSize()') && sol.includes('txMaxPages()'));
  assert.ok(!sol.includes('limit: 20'));
  assert.ok(btc.includes('/txs/chain/') && btc.includes('txMaxPages()'));
  assert.ok(xrp.includes('marker') && xrp.includes('txPageSize()') && !xrp.includes('limit: 20'));
  assert.ok(tron.includes('fingerprint') && tron.includes('txPageSize()') && !tron.includes('limit=20'));
  assert.ok(tron.includes('only_confirmed=true'));
});

test('settleEpoch claims the whole queue with one updateMany and a 15s transaction timeout', () => {
  const body = fn(pool, 'async settleEpoch(', 'async listEpochs(');
  assert.ok(body.includes('where: { id: { in: order }, status: \'QUEUED\''));
  assert.ok(body.includes('if (upd.count !== order.length)'));
  assert.ok(body.includes('}, { timeout: 15_000 });'));
  assert.ok(!/for \(const pid of order\)[\s\S]{0,160}poolPayout\.updateMany/.test(body));
});

test('signer broadcasts return after submit, not after on-chain confirmation', () => {
  const evm = fn(chains, 'async function evmNativeSendVia(', '// Genesis-hash cluster identity');
  const sol = fn(chains, 'export async function solNativeSend(', 'export async function xrpSend(');
  assert.ok(!evm.includes('waitForTransactionReceipt'));
  assert.ok(!evm.includes('EVM tx reverted'));
  assert.ok(evm.indexOf('await args.onSigned?.(signedHash)') < evm.indexOf('sendRawTransaction'));
  assert.ok(!sol.includes('confirmTransaction'));
  assert.ok(!sol.includes('Solana tx failed'));
  assert.ok(sol.indexOf('await args.onSigned?.(bs58.encode(tx.signature))') < sol.indexOf('sendRawTransaction'));
  assert.ok(!signerClient.includes('30_000'));
  assert.ok(signerClient.includes('timeout: env.SIGNER_HTTP_TIMEOUT_MS'));
  assert.ok(signerClient.includes('AbortSignal.timeout(env.SIGNER_HTTP_TIMEOUT_MS)'));
});

test('reconcile uses RECONCILE_INTERVAL_SEC and a single fail-closed DB-lease leader', () => {
  const loops = jobs.slice(jobs.indexOf('export function startBackgroundLoops'));
  assert.ok(loops.includes('const reconcileSec = Math.max(10, env.RECONCILE_INTERVAL_SEC);'));
  assert.ok(loops.includes('const reconcileLeaseTtlSec = reconcileSec * 2 + 60;'));
  assert.ok(loops.includes('jobService.acquireReconcileLease(reconcileLeaseTtlSec)'));
  assert.ok(loops.includes('}, reconcileIntervalMs).unref?.();'));
  assert.ok(!loops.includes('}, 60_000).unref?.();'));
  const lease = fn(jobs, 'async acquireReconcileLease(', 'private processingLeaseMs(');
  assert.ok(lease.includes('INSERT INTO "WatcherLeader"'));
  assert.ok(lease.includes("VALUES (${'reconcile'}"));
  assert.ok(lease.includes('ON CONFLICT ("id") DO UPDATE'));
  assert.ok(lease.includes('"WatcherLeader"."expiresAt" < NOW()'));
  assert.ok(lease.includes('return rows.length > 0 && rows[0]?.holder === this.reconcileHolder;'));
  assert.ok(lease.includes('} catch { return false; }'));
});

test('repair sweeps rotate through backlogs instead of reprocessing the same first batch', () => {
  assert.ok(escrow.includes("private async rotatedBatch<T extends { id: string }>"));
  const reorg = fn(escrow, 'async sweepReorgedDeposits(', 'async sweepConfirmingDeposits(');
  assert.ok(reorg.includes("this.rotatedBatch('reorg', limit"));
  assert.ok(!reorg.includes("creditedAt: 'desc'"));
  assert.ok(reorg.includes("...(afterId ? { id: { gt: afterId } } : {})"));
  const confirming = fn(escrow, 'async sweepConfirmingDeposits(', 'async reconcileStuck(');
  assert.ok(confirming.includes("this.rotatedBatch('confirming', limit"));
  const stuck = fn(escrow, 'async reconcileStuck(', '\n}');
  assert.ok(stuck.includes("this.rotatedBatch('stranded-release', 50"));
  assert.ok(stuck.includes("this.rotatedBatch('mixed-stuck', 50"));
  assert.ok(stuck.includes("this.rotatedBatch('stuck-withdrawals', 50"));
  const payoutReconcile = fn(pool, 'async reconcileBroadcastPayouts(', 'async broadcastPayout(');
  assert.ok(payoutReconcile.includes("where: { status: 'BROADCAST', updatedAt: { lt: cutoff } }"));
  assert.ok(payoutReconcile.includes("where: { id: p.id, status: 'BROADCAST' }, data: { updatedAt: new Date() }"));
});
