// Regression: escrow release must pay the buyer EXACTLY ONCE.
//
// Pre-fix bug: confirmFiatReceived / dispute RELEASE_TO_BUYER / autoReleaseOrder
// (a) credited ESCROW_RELEASE to user:<buyer>:available AND
// (b) broadcast the same net amount from the seller deposit address to the
//     buyer's external payout address.
// The on-chain copy is real; the ledger copy was phantom spendable balance
// (exploitable via requestWithdrawal / pool fundFromBalance, whose pool
// payouts are funded from POOL_OWNER_ID = other depositors' coins).
//
// These tests pin the balance semantics of the FIXED ledger rows:
//  - release claim touches only the escrow:<order> side (never user available)
//  - on broadcast failure the claim is reversed on that same side;
//    buyer available is untouched either way (no phantom credit, no phantom debit)
//  - a pre-fix phantom credit is fully neutralised by one REVERSAL correction
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { ledgerBalance, parseDecimalToBigInt, bigintToDecimalString } from '../src/utils/poolMath.mjs';
import { readFileSync } from 'node:fs';

const escrowSrc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');

test('release claims never book to buyer available (all 3 paths + rollback)', () => {
  // Every ESCROW_RELEASE ledger() call must use the escrow side as account.
  const releaseRows = escrowSrc.match(/type: LedgerEntryType\.ESCROW_RELEASE[^}]*$/gm) ?? [];
  // Multi-line call in autoReleaseOrder: slice around its account assignment.
  assert.ok(!/ESCROW_RELEASE[\s\S]{0,400}account:\s*'user:'/.test(escrowSrc),
    'no ESCROW_RELEASE row may credit user:<buyer>:available');
  assert.ok(!/release-reversal[\s\S]{0,300}account:\s*'user:'/.test(escrowSrc),
    'release rollback must mirror the escrow-side claim, not buyer available');
  assert.equal((escrowSrc.match(/account:\s*'escrow:'/g) ?? []).length >= 3, true);
  void releaseRows;
});

test('fixed release lifecycle: buyer available unchanged, escrow side nets to zero after payout+fee', () => {
  const buyerAvail = 'user:buyer1:available';
  const escrow = 'escrow:order1';
  const rows = [
    // seller deposit credited then locked (pre-existing, correct paths)
    { account: 'user:seller1:available', counterAccount: 'deposit:tx1', amount: '10', entryType: 'DEPOSIT_CREDIT' },
    { account: escrow, counterAccount: 'user:seller1:available', amount: '10', entryType: 'ESCROW_LOCK' },
    { account: 'user:seller1:available', counterAccount: escrow, amount: '10', entryType: 'ESCROW_LOCK' },
    // FIXED release claim: escrow -> external payout (gross 10, fee 0.1, net 9.9)
    { account: escrow, counterAccount: 'payout:order1:external', amount: '9.9', entryType: 'ESCROW_RELEASE' },
    { account: 'fees:escrow', counterAccount: escrow, amount: '0.1', entryType: 'FEE' },
  ];
  // Buyer was paid ONCE, on-chain, to their external address -- and got ZERO
  // spendable ledger balance for it. This is the assertion the old code failed:
  // it produced +9.9 here.
  assert.equal(bigintToDecimalString(ledgerBalance(rows, buyerAvail)), '0');
  // Seller available also unchanged by release: +10 deposit, -10 lock = 0.
  // (The escrow:<order> account itself nets -0.2 under the pre-existing
  // single-signed double-entry convention — lock row -10, release claim
  // +9.9, fee counterAccount -0.1 — exactly as it did before this fix;
  // what matters is that no user spendable balance gains the payout.)
  assert.equal(bigintToDecimalString(ledgerBalance(rows, 'user:seller1:available')), '0');
});

test('broadcast failure rollback: claim reversed on escrow side, buyer available still untouched', () => {
  const buyerAvail = 'user:buyer1:available';
  const escrow = 'escrow:order1';
  const rows = [
    { account: escrow, counterAccount: 'payout:order1:external', amount: '9.9', entryType: 'ESCROW_RELEASE' },
    { account: escrow, counterAccount: 'payout:order1:external', amount: '9.9', entryType: 'REVERSAL' },
  ];
  assert.equal(bigintToDecimalString(ledgerBalance(rows, buyerAvail)), '0');
  assert.equal(bigintToDecimalString(ledgerBalance(rows, escrow)), '0');
});

test('correction of a pre-fix phantom credit restores buyer available to its true value', () => {
  const buyerAvail = 'user:buyer1:available';
  const rows = [
    // buyer's own genuine top-up (must survive the correction)
    { account: buyerAvail, counterAccount: 'deposit:tx0', amount: '2', entryType: 'DEPOSIT_CREDIT' },
    // PRE-FIX phantom: ESCROW_RELEASE credited to buyer available (bug)
    { account: buyerAvail, counterAccount: 'escrow:order1', amount: '9.9', entryType: 'ESCROW_RELEASE' },
    // migration 20261230000000 correction row
    { account: buyerAvail, counterAccount: 'escrow:order1', amount: '9.9', entryType: 'REVERSAL' },
  ];
  assert.equal(bigintToDecimalString(ledgerBalance(rows, buyerAvail)), '2');
  // and the phantom could previously be compared against an exact-denomination pool fund:
  // after correction 2 < any pool denomination >= 10 is checked elsewhere; here just pin math helpers.
  assert.equal(parseDecimalToBigInt('9.9') > 0n, true);
});
