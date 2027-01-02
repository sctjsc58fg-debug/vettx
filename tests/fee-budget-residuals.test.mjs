// Regression: pool value economics (the three reported issues).
//  (1) Pool sweeps and payouts move the FULL fixed denomination (never
//      denom - gas reserve): payouts send the exact denomination, sweeps send
//      the original user debit (denomination + explicit network fee), and a
//      per-note network fee charged ON TOP at entry funds payout gas so the
//      pool hot wallet stays solvent.
//  (2) Pool-payout rediscovery expects the exact sent amount via
//      payoutSendAmount (no reserve subtraction anywhere in the pool path).
//  (3) The RELEASED reconciler still recomputes payoutAmt with the same
//      gross - fee - 2*gas budget used at claim time (escrow release scope).
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const esc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const money = readFileSync(new URL('../src/utils/money.ts', import.meta.url), 'utf8');
const poolMathSrc = readFileSync(new URL('../src/utils/poolMath.mjs', import.meta.url), 'utf8');
const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');

// (1) Pool path never subtracts a gas reserve.
assert.ok(!pool.includes('denomBig - reserveBig') && !/bigintToDecimalString\(denom\s*-\s*(reserve|payoutGas)/.test(pool), 'pool sweep/payout never subtract a gas reserve');
assert.ok(!pool.includes('gasReserveFor'), 'pool service no longer uses the escrow gas reserve');
assert.ok(pool.includes('export async function poolFundDebitBigInt'), 'original user debit helper exists');
assert.ok(pool.includes('const sweepBig = await poolFundDebitBigInt('), 'sweep sends the original debit (denomination + network fee)');
assert.ok(/private payoutSendAmount\(p: \{ asset: any; denomination: any \}\): string \{[\s\S]*?return bigintToDecimalString\(denom\);/.test(pool), 'payout sends the full denomination');
assert.ok(pool.includes('const feeBig = poolNetworkFeeFor(asset, process.env);') && pool.includes('const candidate = bigintToDecimalString(denomBig + feeBig + k * tagStep);'), 'direct deposits ask denomination + fee + tag');
assert.ok(pool.includes('const totalBig = denomBig + feeBig;') && pool.includes('const totalDebitBig = totalBig + sweepGasBig;') && pool.includes('amount: bigintToDecimalString(totalDebitBig)'), 'balance-funded entries debit denomination + fee + up-front sweep gas reserve');
assert.ok(pool.includes('sweepGasReserve='), 'original debit row memo records the sweep gas reserve');
assert.ok(pool.includes('poolUsableTagSlots(denomsForAsset, asset, feeBig)'), 'fee must fit inside the tag window (fail closed otherwise)');
assert.ok(pool.includes('const feeBig = poolNetworkFeeFor') && pool.includes("networkFee: bigintToDecimalString(feeBig)"), 'intent response discloses the network fee');

// (2) Broadcast/rediscovery always send the exact payoutSendAmount.
assert.ok(pool.includes('this.payoutSendAmount(p)') && !pool.includes('denomBig > discReserve ?'),
  'broadcast/rediscovery always send through payoutSendAmount');
assert.ok(pool.includes('amount: payoutAmount, toAddress: p.toAddress'),
  'payout rediscovery and proof discovery expect the exact sent amount');
assert.ok(!pool.includes('amount: p.denomination.toString(), toAddress: p.toAddress, after: p.broadcastAt'),
  'payout rediscovery does not hardcode any other expected amount');

// Explicit network fee defaults/config.
assert.ok(poolMathSrc.includes('DEFAULT_POOL_NETWORK_FEES') && poolMathSrc.includes('POOL_NETWORK_FEE_') && poolMathSrc.includes('export function poolNetworkFeeFor'));
assert.ok(money.includes("from './poolMath.mjs'"), 'money.ts re-exports the single math module');
assert.ok(compose.includes('POOL_NETWORK_FEE_BTC') && compose.includes('POOL_NETWORK_FEE_TRX') && compose.includes('POOL_NETWORK_FEE_DEFAULT'));
// Compose TRX fee 0.3 with tag step keeps direct asks inside (10, 11) TRX.
assert.ok(compose.includes('POOL_NETWORK_FEE_TRX: ${POOL_NETWORK_FEE_TRX:-0.3}'));
// Lowered realistic reserve defaults no longer equal 50% of 0.001 BTC.
assert.ok(!compose.includes('GAS_RESERVE_BTC:-0.0005') && compose.includes('GAS_RESERVE_BTC:-0.00002'));
assert.ok(!compose.includes('GAS_RESERVE_TRX:-5}') && compose.includes('GAS_RESERVE_TRX:-1}'));

// (3) Escrow release budgeting unchanged.
assert.ok(esc.includes('budgetedRec') && esc.includes('legGasRec * 2n'),
  'RELEASED reconciler budgets 2 gas legs like the claim paths');
assert.ok(/if \(budgetedRec <= 0n\)\s*continue;/.test(esc),
  'reconciler skips (never negative-pays) when budget is exhausted');

console.log('fee-budget residuals: all checks passed');
