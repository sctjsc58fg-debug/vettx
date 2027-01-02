// Regression: pool payout auto-fail / refund on an UNKNOWN broadcast.
//   1. broadcastPayout -> failPayout refunded a timed-out payout whose tx could
//      still confirm (all children FAILED -> mixed parent refunded).
//   2. A standalone (direct note) payout that failed left the note SPENT with
//      only the daily tally restored: the user's money was silently gone.
// Fix invariants:
//   - failPayout fails/refunds ONLY when the broadcast is positively proven
//     never sent; UNKNOWN / recorded txHash stays BROADCAST and claimed.
//   - broadcastPayout confirms discovered txs, fails only on a definite
//     pre-broadcast refusal, and leaves UNKNOWN payouts claimed.
//   - A proven-failed standalone payout restores the note to UNSPENT and
//     reverses its pool-spend debit (keyed pool-spend-reversal:<payoutId>).
//   - reconcileBroadcastPayouts is wired into the reconciler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const jobs = readFileSync(new URL('../src/services/job.service.ts', import.meta.url), 'utf8');

const fnBody = (src, startMarker, endMarker) => {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, 'missing ' + startMarker);
  const e = src.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, 'missing end marker ' + endMarker);
  return src.slice(s, e);
};

test('payoutBroadcastState: only signer FAILED/NOT_FOUND or a recorded hash proves state', () => {
  const body = fnBody(pool, 'private async payoutBroadcastState', 'private async markPayoutConfirmed');
  // A recorded txHash can never be declared not-sent.
  assert.ok(body.includes("return v ? { state: 'confirmed', txHash: v.txHash } : { state: 'unknown' };"), 'known hash -> confirmed or unknown only');
  // Discovery by the signer-recorded exact hash (correlationId pool_<id>).
  assert.ok(body.includes("const corr = 'pool_' + p.id;"), 'uses the payout correlationId');
  assert.ok(body.includes('discoverOutgoingTx({'), 'exact-hash discovery via signer-recorded hash');
  // Only the signer's own row proves a definite non-send; signer unreachable (null) is unknown.
  assert.ok(body.includes("if (row && (row.status === 'FAILED' || row.status === 'NOT_FOUND'))"), 'only FAILED/NOT_FOUND prove not-sent');
  assert.ok(body.includes("return { state: 'unknown' };"), 'everything else is unknown');
});

test('failPayout is proof-gated: never fails or refunds an UNKNOWN broadcast', () => {
  const body = fnBody(pool, 'async failPayout(payoutId: any, reason: any)', 'async advanceMixedWithdrawal');
  assert.ok(body.includes('const proof = await this.payoutBroadcastState(p);'), 'must prove broadcast state first');
  assert.ok(body.includes("if (proof.state === 'confirmed')"), 'confirmed tx is confirmed, not failed');
  assert.ok(body.includes("if (proof.state !== 'not-sent')"), 'unknown outcome must refuse to fail');
  const refuseIdx = body.indexOf("if (proof.state !== 'not-sent')");
  const failIdx = body.indexOf("status: 'FAILED'");
  assert.ok(refuseIdx > 0 && failIdx > refuseIdx, 'the FAILED transition must come after the not-sent gate');
  // Conditional claim so only one caller books the refund.
  assert.ok(body.includes("where: { id: payoutId, status: cur.status, txHash: null }"), 'conditional FAILED claim');
  assert.ok(body.includes('await refundFailedStandalonePayoutTx(tx, cur, why);'), 'standalone payouts get a real refund');
});

test('broadcastPayout: unknown send errors never call failPayout; definite refusals do', () => {
  const body = fnBody(pool, 'async broadcastPayout(payoutId: any)', 'async failPayout(payoutId: any, reason: any)');
  const catchIdx = body.indexOf('catch (err)');
  assert.ok(catchIdx > 0, 'send error handler present');
  const tail = body.slice(catchIdx);
  assert.ok(tail.includes('const definite = walletService.isDefiniteNoBroadcast(err);'), 'classifies the error');
  assert.ok(tail.includes('discoverOutgoingTx('), 'discovers by exact hash before giving up');
  assert.ok(tail.includes('if (discovered) {'), 'a discovered tx is confirmed');
  assert.ok(tail.includes("if (definite) {"), 'definite refusal branch');
  assert.ok(tail.includes("POOL_PAYOUT_BROADCAST_UNKNOWN"), 'unknown outcome is audited');
  const definiteIdx = tail.indexOf('if (definite) {');
  const failCallIdx = tail.indexOf('await this.failPayout(payoutId,');
  const throwIdx = tail.indexOf('throw err;');
  assert.ok(definiteIdx < failCallIdx, 'failPayout only inside the definite branch');
  assert.ok(failCallIdx < throwIdx, 'unknown path throws (job retries discovery) without failing the payout');
  // The unknown branch must not reach failPayout.
  const between = tail.slice(definiteIdx, throwIdx);
  assert.ok((between.match(/failPayout\(/g) || []).length === 1, 'failPayout appears once, in the definite branch only');
  // Old direct-update confirm is replaced by the guarded helper.
  assert.ok(!/await prisma\.poolPayout\.update\(\{ where: \{ id: payoutId \}, data: \{ status: 'CONFIRMED'/.test(body), 'confirmation goes through markPayoutConfirmed');
});

test('proven-failed standalone payout restores the note and reverses its pool-spend debit', () => {
  const body = fnBody(pool, 'async function refundFailedStandalonePayoutTx', 'export async function settleMixedWithdrawalTx');
  // Note: SPENT -> UNSPENT, only for the note still bound to this payout.
  assert.ok(body.includes("where: { payoutId: cur.id, userId: cur.userId, status: 'SPENT' }"), 'finds the payout note');
  assert.ok(body.includes("data: { status: 'UNSPENT', payoutId: null, spentAt: null }"), 'restores the note');
  assert.ok(body.includes("where: { id: note.id, payoutId: cur.id, status: 'SPENT' }"), 'conditional restore');
  assert.ok(body.includes('if (restoredNote.count !== 1)'), 'ledger reversal only when the note was actually restored');
  // Ledger: credit-type entry on the pool account under the pool-spend-reversal key.
  assert.ok(body.includes("idempotencyKey: 'pool-spend-reversal:' + cur.id"), 'idempotent reversal entry');
  assert.ok(body.includes('type: LedgerEntryType.ESCROW_REFUND'), 'credit-type entry (pool account balance restored)');
  assert.ok(body.includes('account: poolAccountName(cur.network, cur.asset, cur.denomination.toString())'), 'same pool account withdraw() debited');
  assert.ok(body.includes("counter: 'pool-payout:' + cur.id"), 'counter references the payout debit');
  // Tallies restored through the single raw+USD helper.
  assert.ok(body.includes('await restoreVelocity(tx, acct, cur.asset, cur.denomination.toString())'), 'raw + USD tally restored via helper');
  // The old tally-only branch must be gone from failPayout.
  const failBody = fnBody(pool, 'async failPayout(payoutId: any, reason: any)', 'async advanceMixedWithdrawal');
  assert.ok(!failBody.includes('dailyWithdrawn'), 'failPayout delegates refund to the helper');
});

test('reconciler confirms proven payouts, fails only proven-unsent ones, is wired in', () => {
  const body = fnBody(pool, 'async reconcileBroadcastPayouts', 'async broadcastPayout(payoutId: any)');
  assert.ok(body.includes("where: { status: 'BROADCAST', updatedAt: { lt: cutoff } }"), 'bounded to stale BROADCAST payouts');
  assert.ok(body.includes("if (proof.state === 'confirmed')"), 'confirms proven txs');
  assert.ok(body.includes("else if (proof.state === 'not-sent')"), 'fails only proven-unsent');
  assert.ok(body.includes('await this.failPayout(p.id,'), 'goes through the proof-gated failPayout');
  assert.ok(body.includes('POOL_PAYOUT_STUCK_UNKNOWN'), 'unknown stays claimed and audited');
  assert.ok(jobs.includes('await poolService.reconcileBroadcastPayouts()'), 'wired into jobService.reconcile');
});
