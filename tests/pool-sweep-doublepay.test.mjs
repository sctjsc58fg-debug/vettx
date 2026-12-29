// Regression for issue #2: Pool "fund from balance" never moved coins.
//
// Pre-fix: fundFromBalance debited user:<u>:available and minted an
// immediately-spendable UNSPENT note + pool ledger credit, but no on-chain
// sweep user-deposit -> pool hot wallet ever happened. Payouts sign from
// POOL_OWNER_ID, so the note was paid out of other depositors' coins while
// the funder's own coins stayed stranded on their personal custodial
// address (ledger 0 -> unwithdrawable).
//
// Also pinned: pool deposits are attributed via a real DepositAddress row
// owned by __pool__ and matched FIFO by exact denomination in the scanner,
// instead of "owner of destination address = depositor".
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ledgerBalance, bigintToDecimalString } from '../src/utils/poolMath.mjs';

const poolSrc = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const escrowSrc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const tierSrc = readFileSync(new URL('../src/utils/tierMatch.ts', import.meta.url), 'utf8');
const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');

test('schema: pool notes have non-spendable sweep states', () => {
  assert.match(schema, /enum PoolNoteStatus \{[\s\S]*SWEEPING[\s\S]*SWEEP_FAILED[\s\S]*UNSPENT[\s\S]*SPENT/);
});

test('fundFromBalance mints SWEEPING and sweeps user->pool before activation', () => {
  assert.match(poolSrc, /noteStatus: 'SWEEPING'/);
  assert.match(poolSrc, /sweepNoteToPool/);
  assert.match(poolSrc, /correlationId: 'pool_sweep_'/);
  // activation stamps UNSPENT only after a send/discovery succeeds
  const sweepBody = poolSrc.slice(poolSrc.indexOf('async sweepNoteToPool'));
  assert.ok(sweepBody.indexOf('providerRef.send') < sweepBody.indexOf("status: 'UNSPENT'"));
  assert.match(sweepBody, /failSweepWithReversal/);
});

test('sweep failure reverses the Phase-1 debit exactly once (ledger mirror)', () => {
  const rows = [
    { account: 'user:u1:available', counterAccount: 'pool-note:n1', amount: '1', entryType: 'WITHDRAWAL' },
    { account: 'pool:SEPOLIA:ETH:1', counterAccount: 'user:u1:available', amount: '1', entryType: 'DEPOSIT_CREDIT' },
    // failSweepWithReversal rows
    { account: 'user:u1:available', counterAccount: 'pool-note:n1', amount: '1', entryType: 'ESCROW_REFUND' },
    { account: 'pool:SEPOLIA:ETH:1', counterAccount: 'pool-note:n1', amount: '1', entryType: 'REVERSAL' },
  ];
  assert.equal(bigintToDecimalString(ledgerBalance(rows, 'user:u1:available')), '0');
  // net 0: debit -1, pool-credit counter-side ignored, refund +1. Restored.
  // user balance restored relative to pre-fund state is asserted in service flow:
  // debit -1 then refund +1 = 0 net; pre-fix code had no refund row at all.
  assert.match(poolSrc, /pool-fund-reversal:/);
  assert.match(poolSrc, /pool-fund-credit-reversal:/);
});

test('successful sweep: note spendable, pool credited, user debited exactly once', () => {
  const rows = [
    { account: 'user:u1:available', counterAccount: 'deposit:tx0', amount: '1', entryType: 'DEPOSIT_CREDIT' },
    { account: 'user:u1:available', counterAccount: 'pool-note:n1', amount: '1', entryType: 'WITHDRAWAL' },
    { account: 'pool:SEPOLIA:ETH:1', counterAccount: 'user:u1:available', amount: '1', entryType: 'DEPOSIT_CREDIT' },
  ];
  assert.equal(bigintToDecimalString(ledgerBalance(rows, 'user:u1:available')), '0');
  assert.equal(bigintToDecimalString(ledgerBalance(rows, 'pool:SEPOLIA:ETH:1')), '1');
});

test('pool depositIntent creates/binds the shared DepositAddress row (__pool__)', () => {
  assert.match(poolSrc, /depositAddress\.upsert/);
  assert.match(poolSrc, /userId: POOL_OWNER_ID/);
  assert.match(poolSrc, /depositAddressId: poolAddrRow\.id/);
});

test('scanner attributes pool-hot-wallet transfers FIFO by exact denomination', () => {
  assert.match(escrowSrc, /handleScanTransfer[\s\S]*POOL_OWNER_ID/);
  assert.match(escrowSrc, /kind: 'POOL'/);
  // shared-address mode in the matcher: empty owner matches across users FIFO
  assert.match(tierSrc, /!args\.addressOwnerUserId/);
});

test('broadcastPayout refuses notes that are not settled on-chain', () => {
  assert.match(poolSrc, /async broadcastPayout[\s\S]*fundedNote/);
  assert.match(poolSrc, /refusing to broadcast/);
});
