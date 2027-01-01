// Regression: anyone can claim other users' pool sweeps as their own deposit
// via claimDepositByTxHash -> creditTopUp (wrong pool denomination fell back to
// an open TOPUP intent). Fix requires:
//   1. no fallback from a POOL intent to a TOPUP intent;
//   2. refuse transfers sent by a platform address or recorded in SignerBroadcast;
//   3. ONE uniqueness key per on-chain transfer across pool/topup/order credits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const origin = readFileSync(new URL('../src/utils/transferOrigin.ts', import.meta.url), 'utf8');

test('creditTopUp never falls back from a POOL intent to a TOPUP intent', () => {
  const body = escrow.slice(escrow.indexOf('async creditTopUp'), escrow.indexOf('async fundOrderFromBalance'));
  assert.ok(!body.includes("kind: 'TOPUP'"), 'POOL amount mismatch must not re-target a TOPUP intent');
  assert.ok(!/const fallback = await tx\.depositIntent\.findFirst/.test(body), 'fallback lookup must be gone');
  assert.ok(body.includes("reason: 'wrong pool denomination'"), 'wrong pool denomination must fail closed');
});

test('creditTopUp and processVerifiedDeposit refuse platform-originated transfers', () => {
  const topup = escrow.slice(escrow.indexOf('async creditTopUp'), escrow.indexOf('async fundOrderFromBalance'));
  assert.ok(topup.includes('assertNotPlatformOriginatedTransfer(tx, { network: a.network, txHash: a.txHash, verified })'));
  const order = escrow.slice(escrow.indexOf('async processVerifiedDeposit'), escrow.indexOf('async handleReorg'));
  assert.ok(order.includes('assertNotPlatformOriginatedTransfer(tx, { network: args.network, txHash: args.txHash, verified })'));
});

test('origin guard checks SignerBroadcast, platform deposit addresses, and fee wallets', () => {
  assert.ok(origin.includes('tx.signerBroadcast.findFirst'), 'must refuse tx recorded by the signer');
  assert.ok(origin.includes('tx.depositAddress.findMany'), 'must refuse tx sent from any platform deposit/pool address');
  assert.ok(origin.includes('platformFeeWallets()'), 'must refuse tx sent from the platform fee wallet');
  assert.ok(origin.includes('verified?.fromAddress'), 'account chains expose the sender top-level');
  assert.ok(origin.includes('verified?.inputs'), 'UTXO/multi-transfer chains expose senders on inputs');
});

test('one uniqueness key per on-chain transfer (pool uses deposit:<network>:<hash>)', () => {
  assert.ok(pool.includes("['deposit:' + a.network + ':' + a.txHash, 'pool-deposit:' + a.network + ':' + a.txHash]"), 'pool duplicate check must use the unified key (plus legacy)');
  assert.ok(pool.includes("idem: 'deposit:' + a.network + ':' + a.txHash"), 'new pool ledger write must use the unified key');
  assert.ok(!pool.includes("idem: 'pool-deposit:'"), 'pool must not write a second key namespace');
  // legacy rows are still detected so pre-upgrade credits are never repeated
  const fn = pool.slice(pool.indexOf('export async function creditPoolDepositTx'), pool.indexOf('export class PoolService'));
  assert.ok(fn.includes("'pool-deposit:' + a.network + ':' + a.txHash"), 'legacy pool-deposit key must still be checked');
  assert.ok(fn.includes('assertNotPlatformOriginatedTransfer(tx, { network: a.network, txHash: a.txHash })'), 'mint-side guard');
  const topup = escrow.slice(escrow.indexOf('async creditTopUp'), escrow.indexOf('async fundOrderFromBalance'));
  assert.ok(topup.includes("'pool-deposit:' + a.network + ':' + a.txHash"), 'creditTopUp must also detect legacy pool credits');
});
