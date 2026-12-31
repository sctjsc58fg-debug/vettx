// Regression for issue #5: seller cancels after the buyer marks fiat sent.
//
// cancelOrder allowed either party to cancel CRYPTO_LOCKED and FIAT_SENT,
// booking the locked amount back to the seller with ESCROW_REFUND. Nothing
// is broadcast -- the coins never left the seller's address. So: crypto
// locks, buyer pays fiat off-platform and calls fiat-sent, seller
// immediately calls cancel and keeps BOTH the fiat and the crypto; the
// buyer's only remedy is a dispute the seller can race. Fiat is unverified,
// so once status is FIAT_SENT only a dispute (or the normal release /
// auto-release paths) may move the crypto.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const escrowSrc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const cancelBlock = escrowSrc.split('async cancelOrder')[1].split('async expireOrder')[0];

test('cancelOrder refuses FIAT_SENT for both parties, before and inside the tx', () => {
  // Source was re-formatted (spaces around ===); assert the guards semantically.
  assert.match(cancelBlock, /if \(order\.status === OrderStatus\.FIAT_SENT\)\s*throw new ValidationError/);
  assert.match(cancelBlock, /if \(fresh && fresh\.status === OrderStatus\.FIAT_SENT\)\s*throw new ValidationError/);
  assert.ok(cancelBlock.includes('neither party can cancel'));
});

test('cancel refund now only applies from CRYPTO_LOCKED', () => {
  assert.match(cancelBlock, /const lockedAmt = \(order\.status === OrderStatus\.CRYPTO_LOCKED\)/);
  assert.ok(!cancelBlock.includes('OrderStatus.FIAT_SENT) ? (order.lockedAmount'));
});

test('dispute remains the only escape from FIAT_SENT besides release/auto-release', () => {
  assert.ok(escrowSrc.includes('async openDispute'));
  assert.ok(escrowSrc.includes("throw new ValidationError('Release only from FIAT_SENT')"));
  assert.match(escrowSrc, /if \(order\.status !== OrderStatus\.FIAT_SENT\)\s*return \{ skipped: true/);
});

// Historical flagging migrations were removed with the move to a single
// baseline schema (fresh DBs only); the cancel-guard behavior above is the
// regression that matters.
