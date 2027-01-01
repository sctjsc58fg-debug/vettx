// Disputes opened BEFORE funds are locked must be resolvable/cancellable.
// Pre-fix: openDispute allowed AWAITING_DEPOSIT orders, but both staff
// outcomes (RELEASE_TO_BUYER / REFUND_TO_SELLER) required locked escrow, and
// cancelOrder refuses DISPUTED orders -> the dispute was wedged forever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const start = escrow.indexOf('async resolveDispute(');
const end = escrow.indexOf('async cancelOrder(', start);
assert.ok(start > 0 && end > start, 'resolveDispute block found');
const resolveSrc = escrow.slice(start, end);
const refundIdx = resolveSrc.indexOf("if (outcome === 'REFUND_TO_SELLER')");
const releaseIdx = resolveSrc.indexOf("if (outcome === 'RELEASE_TO_BUYER')");
assert.ok(refundIdx > 0 && releaseIdx > 0, 'both outcomes present');

test('openDispute still permits pre-lock orders (the case the fix covers)', () => {
  const openStart = escrow.indexOf('async openDispute(');
  const openEnd = escrow.indexOf('async submitDisputeProof(', openStart);
  const openSrc = escrow.slice(openStart, openEnd);
  assert.ok(openSrc.includes('Cannot dispute terminal/completed order'));
  for (const st of ['AWAITING_DEPOSIT', 'AWAITING_PAYMENT_DETAILS']) {
    assert.ok(!openSrc.includes('OrderStatus.' + st), 'openDispute does not blanket-refuse ' + st);
  }
});

test('unfunded dispute closes via REFUND_TO_SELLER without ledger movement', () => {
  const refund = resolveSrc.slice(refundIdx, end);
  assert.ok(refund.includes('const hasLockedFunds'), 'refund path reads locked funds in-tx');
  assert.ok(refund.includes('if (!hasLockedFunds)'), 'unfunded branch exists');
  const unfundedStart = refund.indexOf('if (!hasLockedFunds)');
  const fundedStart = refund.indexOf('const locked = await requireLockedEscrowAmount');
  assert.ok(fundedStart > unfundedStart, 'unfunded branch precedes the funded-refund lock check');
  const unfunded = refund.slice(unfundedStart, fundedStart);
  // no money is created or moved: no ledger() call and no ESCROW_REFUND inside
  // the unfunded branch
  assert.ok(!/\bledger\(tx/.test(unfunded), 'unfunded close writes NO ledger entries');
  assert.ok(!unfunded.includes('ESCROW_REFUND'), 'unfunded close does not fabricate a refund');
  assert.ok(!unfunded.includes('broadcastReleaseOrRollback'), 'unfunded close broadcasts nothing');
  // closes the dispute + cancels the order, clearing lock fields
  assert.ok(unfunded.includes('tx.dispute.update(') && unfunded.includes('resolvedById: actor.id'));
  assert.ok(/bump\(tx, fresh\.id, OrderStatus\.DISPUTED, \{ status: OrderStatus\.CANCELLED, lockedAmount: null, lockedTxHash: null \}\)/.test(unfunded), 'unfunded dispute cancels the order and clears lock fields');
  // TOTP step-up stays mandatory (staff must have TOTP enrolled)
  assert.ok(unfunded.includes('consumeStepUpTx(tx, actor.id, totpRefund)'));
  assert.ok(unfunded.includes("DISPUTE_CLOSED_UNFUNDED"), 'audit action recorded');
  assert.ok(unfunded.includes('depositIntent.updateMany('), 'pending deposit intents expired');
});

test('unfunded close fails closed if the ledger says funds WERE locked', () => {
  const unfundedStart = resolveSrc.indexOf('if (!hasLockedFunds)');
  const fundedStart = resolveSrc.indexOf('const locked = await requireLockedEscrowAmount');
  const unfunded = resolveSrc.slice(unfundedStart, fundedStart);
  assert.ok(unfunded.includes('escrowLedgerEntry.findFirst('), 'checks for ESCROW_LOCK entries');
  assert.ok(unfunded.includes("entryType: LedgerEntryType.ESCROW_LOCK"));
  assert.ok(unfunded.includes('reconcile the escrow ledger'), 'stray lock throws instead of cancelling');
  const strayIdx = unfunded.indexOf('if (strayLock)');
  const cancelIdx = unfunded.indexOf('status: OrderStatus.CANCELLED');
  assert.ok(strayIdx > 0 && cancelIdx > strayIdx, 'stray-lock throw precedes the cancel bump');
});

test('RELEASE_TO_BUYER on an unfunded order refuses and points at REFUND_TO_SELLER', () => {
  const release = resolveSrc.slice(releaseIdx, refundIdx);
  assert.ok(release.includes('no crypto was ever locked for this order'));
  assert.ok(release.includes('Resolve with outcome REFUND_TO_SELLER'));
  // guard runs before the release preconditions/wallet access
  const guardIdx = release.indexOf('no crypto was ever locked');
  const payoutIdx = release.indexOf('missing buyer payout address');
  const walletIdx = release.indexOf('walletService.assertEscrowAvailable()');
  assert.ok(guardIdx > 0 && guardIdx < payoutIdx && guardIdx < walletIdx, 'unfunded guard runs first');
});

test('refund path re-reads the order inside the transaction (no stale lock decision)', () => {
  const refund = resolveSrc.slice(refundIdx, end);
  assert.ok(refund.includes('const fresh = await tx.order.findUnique('));
  assert.ok(refund.includes("if (!fresh || fresh.status !== OrderStatus.DISPUTED)"));
  assert.ok(refund.includes("requireLockedEscrowAmount(tx, fresh, 'refund escrow funds to seller', true)"), 'funded refund uses the fresh row');
  assert.ok(refund.includes("fresh.sellerId"), 'funded refund credits the fresh seller row');
  // TOTP is required for the unfunded close too
  assert.ok(resolveSrc.includes("assertStepUpTx(tx, actor.id, input.totpCode, true, 'Staff TOTP step-up is required for dispute refund (staff must have TOTP enrolled)')"));
});

test('behavioral test + runner exist and are wired to an isolated schema', () => {
  assert.ok(existsSync(new URL('./dispute-unfunded-inner.ts', import.meta.url)));
  const runner = readFileSync(new URL('./run-dispute-unfunded.sh', import.meta.url), 'utf8');
  assert.ok(runner.includes('dispute_unfunded_test'));
  assert.ok(runner.includes('DROP SCHEMA IF EXISTS dispute_unfunded_test CASCADE'));
  assert.ok(runner.includes('npx tsx tests/dispute-unfunded-inner.ts'));
});
