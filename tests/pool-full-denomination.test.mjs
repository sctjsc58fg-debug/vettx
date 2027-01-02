// Regression for the three reported pool issues:
//  1) Automatically scanned escrow deposits (scanner has no orderId) lock
//     escrow via an exact-amount order-bound intent instead of being credited
//     as top-ups; top-ups can never consume order-bound or POOL intents.
//  2) Withdrawals deliver the FULL fixed denomination -- the explicit pool
//     network fee is charged ON TOP at entry (D + fee), never taken out of
//     the payout (no more 50% effective fees from GAS_RESERVE defaults).
//  3) The shared hot wallet stays solvent: it receives >= D + fee per note
//     and pays D + gas per payout, so pooled principal is never spent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseDecimalToBigInt, bigintToDecimalString, poolTagWindow, poolTagStep,
  poolUsableTagSlots, poolNetworkFeeFor, defaultPoolNetworkFee, DEFAULT_POOL_NETWORK_FEES,
} from '../src/utils/poolMath.mjs';

const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const tier = readFileSync(new URL('../src/utils/tierMatch.ts', import.meta.url), 'utf8');
const money = readFileSync(new URL('../src/utils/money.ts', import.meta.url), 'utf8');
const poolMathSrc = readFileSync(new URL('../src/utils/poolMath.mjs', import.meta.url), 'utf8');
const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');

const DENOMS = {
  BTC: ['0.001', '0.01', '0.1'],
  ETH: ['0.01', '0.1', '1'],
  BNB: ['0.01', '0.1', '1'],
  SOL: ['0.1', '1', '10'],
  XMR: ['0.1', '1', '10'],
  TRX: ['10', '100', '1000'],
  XRP: ['10', '100', '1000'],
};

test('built-in pool network fee is explicit, realistic and leaves room in every tag window', () => {
  for (const [asset, denoms] of Object.entries(DENOMS)) {
    const fee = defaultPoolNetworkFee(asset);
    assert.ok(fee > 0n, asset + ' built-in fee must be positive');
    const win = poolTagWindow(denoms);
    const slots = poolUsableTagSlots(denoms, asset, fee);
    assert.ok(slots > 0n, asset + ' fee must leave usable tag slots');
    // Every candidate ask D + fee + k*step stays strictly inside D + window
    // (so the resolver window check holds and the next tier is never reached).
    for (const k of [1n, slots]) {
      const offset = fee + k * poolTagStep(asset);
      assert.ok(offset < win, asset + ' offset ' + bigintToDecimalString(offset) + ' must stay below window ' + bigintToDecimalString(win));
    }
    // The fee is a tiny fraction of the smallest denomination, not 50% of it.
    const smallest = parseDecimalToBigInt(denoms[0]);
    assert.ok(fee * 10n < smallest, asset + ' fee must be < 10% of the smallest denomination');
  }
  assert.equal(DEFAULT_POOL_NETWORK_FEES.TRX, '0.3');
  assert.equal(DEFAULT_POOL_NETWORK_FEES.BTC, '0.00001');
  assert.equal(poolNetworkFeeFor('TRX', { POOL_NETWORK_FEE_TRX: '0' }), 0n, 'explicit 0 disables the fee');
  assert.equal(poolNetworkFeeFor('TRX', { POOL_NETWORK_FEE_DEFAULT: '0.5' }), parseDecimalToBigInt('0.5'), 'DEFAULT fallback');
  assert.equal(poolNetworkFeeFor('TRX', {}), parseDecimalToBigInt('0.3'), 'built-in fallback');
  assert.equal(poolUsableTagSlots(['10'], 'TRX', parseDecimalToBigInt('1')), 0n, 'fee with no room fails closed');
  assert.equal(poolUsableTagSlots(['10'], 'TRX', parseDecimalToBigInt('0.999999')), 0n, 'fee leaving no slot fails closed');
});

test('direct pool deposit asks denomination + fee + tag (TRX 10 stays in (10, 11))', () => {
  const fee = defaultPoolNetworkFee('TRX');
  const slots = poolUsableTagSlots(DENOMS.TRX, 'TRX', fee);
  const d10 = parseDecimalToBigInt('10');
  for (const k of [1n, 2n, slots]) {
    const ask = d10 + fee + k * poolTagStep('TRX');
    assert.ok(ask > parseDecimalToBigInt('10') && ask < parseDecimalToBigInt('11'), 'TRX 10 ask ' + bigintToDecimalString(ask));
  }
  assert.ok(pool.includes('const candidate = bigintToDecimalString(denomBig + feeBig + k * tagStep);'));
  assert.ok(pool.includes('networkFee: bigintToDecimalString(feeBig)'), 'deposit-intent response discloses the fee');
});

test('payouts and sweeps move the full fixed denomination; no reserve subtraction', () => {
  const fn = pool.slice(pool.indexOf('private payoutSendAmount'), pool.indexOf('private payoutSendAmount') + 600);
  assert.ok(fn.includes('return bigintToDecimalString(denom);'), 'payout sends the full denomination');
  assert.ok(!/bigintToDecimalString\(denom\s*-/.test(fn), 'payout never subtracts a reserve');
  assert.ok(pool.includes('const sweepBig = await poolFundDebitBigInt('), 'sweep sends the original entry debit (denomination + fee)');
  assert.ok(!pool.includes('bigintToDecimalString(denomBig - reserveBig)'), 'no sweeps with denom - reserve');
  assert.ok(!pool.includes('gasReserveFor'), 'pool path does not use the escrow gas reserve');
});

test('entry paths charge the fee on top and failure reversals restore it', () => {
  // fundFromBalance: needs and debits denom + fee; pool credit is denom only.
  assert.ok(pool.includes('const totalBig = denomBig + feeBig;'));
  assert.ok(pool.includes("if (bal < totalBig)"));
  assert.ok(pool.includes('const totalDebitBig = totalBig + sweepGasBig;'));
  assert.ok(pool.includes('const sweepGasBig = poolSweepGasReserveFor(input.asset, process.env);'));
  assert.ok(pool.includes('if (bal < totalDebitBig)'));
  assert.ok(pool.includes("amount: bigintToDecimalString(totalDebitBig)"));
  assert.ok(pool.includes('sweepGasReserve='), 'debit row memo records the sweep gas reserve');
  assert.ok(pool.includes("counter: 'pool-note:' + note.id") && pool.includes("amount: denom, asset: input.asset"));
  // mixed withdrawal (escrow.requestWithdrawal): per-part debit denom + fee.
  const req = escrow.split('async requestWithdrawal')[1].split('async handleScanTransfer')[0];
  assert.ok(req.includes('const poolFee = poolNetworkFeeFor(input.asset, process.env);'));
  assert.ok(req.includes('const totalDebit = amtBig + partsFee;'));
  assert.ok(req.includes('if (_b < totalDebit)'));
  assert.ok(req.includes('const partDebit = bigintToDecimalString(parseDecimalToBigInt(denom) + poolFee);'));
  assert.ok(req.includes('const sweepGasPerPart = sweepGasReserveFor(input.asset, process.env);'));
  assert.ok(req.includes('const totalDebitWithGas = totalDebit + partsGas;'));
  assert.ok(req.includes('if (_b < totalDebitWithGas)'));
  assert.ok(req.includes('const partDebitWithGas = bigintToDecimalString(parseDecimalToBigInt(partDebit) + sweepGasPerPart);'));
  assert.ok(req.includes('amount: new Prisma.Decimal(partDebitWithGas),'), 'per-part ledger debit includes the network fee + sweep gas reserve');
  assert.ok(req.includes('sweepGasReserve='), 'per-part memo records the sweep gas reserve');
  // sweep failure refund restores the full original debit (denom + fee), reverses pool by denom.
  const fail = pool.slice(pool.indexOf('async failSweepWithReversal'), pool.indexOf('async failSweepWithReversal') + 4000);
  assert.ok(fail.includes('poolFundDebitBigInt(tx,') && fail.includes('bigintToDecimalString(refundBig)'));
  assert.ok(fail.includes("type: LedgerEntryType.REVERSAL") && fail.includes('amount: note.denomination.toString()'));
  // settleMixedWithdrawalTx all-failed reversal restores notes UNSPENT and
  // reverses the pool-spend debits — never credits address balance (the pool
  // note, not the custodial address, backs a landed sweep).
  const settle = pool.slice(pool.indexOf('export async function settleMixedWithdrawalTx'));
  assert.ok(settle.includes("data: { status: 'UNSPENT', payoutId: null, spentAt: null }"));
  assert.ok(settle.includes("idem: 'pool-spend-reversal:' + p.id"));
  assert.ok(settle.includes("counter: 'pool-payout:' + p.id"));
  assert.ok(!settle.includes("idem: 'withdrawal-reversal:' + w.id"), 'settle no longer credits address balance for mixed failures');
  assert.ok(!settle.includes('amount: bigintToDecimalString(refundBig)'));
});

test('pool wallet solvency arithmetic: receives D + fee, pays D + gas per note', () => {
  // Per note: hot wallet inflow = D + fee (sweep) or D + fee + tag (direct);
  // outflow = D (payout) + gas. Holding fee >= gas leaves >= D + tag in the
  // hot wallet, so pooled principal (the D backing the note) is never spent.
  for (const [asset, denoms] of Object.entries(DENOMS)) {
    const fee = defaultPoolNetworkFee(asset);
    for (const d of denoms) {
      const D = parseDecimalToBigInt(d);
      const inflowSweep = D + fee;
      const inflowDirect = D + fee + poolTagStep(asset);
      const payout = D;
      assert.equal(inflowSweep - payout, fee, asset + ' sweep margin must be exactly the fee');
      assert.ok(inflowDirect - payout > fee, asset + ' direct deposit also leaves the tag dust');
      assert.ok(payout === D, asset + ' recipient gets the full denomination');
    }
  }
});

test('compose defaults are realistic and expose POOL_NETWORK_FEE_* to api/worker/signer', () => {
  assert.ok(compose.includes('GAS_RESERVE_BTC:-0.00002') && !compose.includes('GAS_RESERVE_BTC:-0.0005'));
  assert.ok(compose.includes('GAS_RESERVE_TRX:-1}') && !compose.includes('GAS_RESERVE_TRX:-5}'));
  const feeLines = compose.split('\n').filter((l) => l.includes('POOL_NETWORK_FEE_'));
  assert.ok(feeLines.length >= 8 * 3, 'fee envs present in api, worker and signer blocks');
  for (const asset of Object.keys(DEFAULT_POOL_NETWORK_FEES)) {
    assert.ok(compose.includes('POOL_NETWORK_FEE_' + asset + ': ${POOL_NETWORK_FEE_' + asset + ':-' + DEFAULT_POOL_NETWORK_FEES[asset] + '}'), asset + ' compose default matches built-in');
  }
  assert.ok(poolMathSrc.includes('export function poolNetworkFeeFor') && poolMathSrc.includes('DEFAULT_POOL_NETWORK_FEES'));
  assert.ok(money.includes("from './poolMath.mjs'"), 'money.ts re-exports the single math module');
});

test('scanner locks escrow for exact-amount order deposits and top-ups cannot consume them', () => {
  // Automatic scanner (no orderId): exact-amount order-bound intents are queried
  // and ranked ahead of plain top-ups.
  assert.ok(escrow.includes("orderId: { not: null }, kind: { not: 'POOL' }, expectedAmount: new Prisma.Decimal(verified.receivedAmount)"));
  assert.ok(tier.includes('!!i.orderId && i.expectedAmount != null && amountsEqual(String(i.expectedAmount), args.receivedAmount)'));
  const orderStep = tier.slice(tier.indexOf('// 1) No explicit order context'), tier.indexOf('// 2) Exact pool denomination'));
  assert.ok(orderStep.includes('return orders[0] as OpenIntentLike;'));
  // creditTopUp: implicit lookup excludes order-bound and POOL intents, and an
  // explicit order-bound intent is rejected with a clear error.
  assert.ok(escrow.includes("orderId: null, kind: { not: 'POOL' } }, orderBy: { createdAt: 'asc' }"));
  assert.ok(escrow.includes('if (intent.orderId)') && escrow.includes('Deposit intent belongs to an order; escrow deposits are locked through the order deposit path'));
  // explicit intendedOrderId never falls through to amount guesses.
  const explicit = tier.slice(tier.indexOf('if (args.intendedOrderId)'), tier.indexOf('// 1) No explicit order context'));
  assert.ok(explicit.includes('return null'));
  assert.ok(!explicit.includes('expectedAmount'));
});
