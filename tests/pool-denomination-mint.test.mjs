// Regression: pool deposits must mint the intent's OWN denomination.
// Old bug (escrow.creditTopUp): first configured denomination within 1 unit
// below the received amount. A 0.1 BTC deposit minted 0.001, 1 ETH minted
// 0.01, 1 SOL minted 0.1 (BNB/XMR/XRP same shape). Fix: resolve the note
// denomination from the intent's stored denomination column (poolMath
// resolvePoolDenomination), never from the received amount.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePoolDenomination, parseDecimalToBigInt, bigintToDecimalString } from '../src/utils/poolMath.mjs';

// Mirrors POOL_DENOMINATIONS in src/config/networks.ts.
const DENOMS = {
  BITCOIN_BTC: ['0.001', '0.01', '0.1'],
  ETHEREUM_ETH: ['0.01', '0.1', '1'],
  SEPOLIA_ETH: ['0.01', '0.1', '1'],
  SOLANA_SOL: ['0.1', '1', '10'],
  SOLANA_DEVNET_SOL: ['0.1', '1', '10'],
  BSC_BNB: ['0.01', '0.1', '1'],
  MONERO_XMR: ['0.1', '1', '10'],
  TRON_TRX: ['10', '100', '1000'],
  XRP_XRP: ['10', '100', '1000'],
};
// Tag step = one atomic unit per asset (same table as poolMath poolTagStep).
const STEPS = {
  BITCOIN_BTC: 10n ** 10n,
  ETHEREUM_ETH: 1n, SEPOLIA_ETH: 1n, BSC_BNB: 1n,
  SOLANA_SOL: 10n ** 9n, SOLANA_DEVNET_SOL: 10n ** 9n,
  TRON_TRX: 10n ** 12n, XRP_XRP: 10n ** 12n,
  MONERO_XMR: 10n ** 6n,
};
const tagged = (denom, k = 7, step = 10n ** 10n) => bigintToDecimalString(parseDecimalToBigInt(denom) + BigInt(k) * step);
const taggedFor = (key, denom, k = 7) => tagged(denom, k, STEPS[key]);

function oldBuggy(received, denoms) {
  const recv = parseDecimalToBigInt(received);
  return denoms.find((d) => { const db = parseDecimalToBigInt(d); return recv >= db && recv - db < 10n ** 18n; });
}

test('vuln shape: stored denomination wins for every reported asset', () => {
  const cases = [
    ['BITCOIN_BTC', '0.1', '0.001'],
    ['BITCOIN_BTC', '0.01', '0.001'],
    ['BITCOIN_BTC', '0.001', undefined],
    ['ETHEREUM_ETH', '1', '0.01'],
    ['ETHEREUM_ETH', '0.1', '0.01'],
    ['SEPOLIA_ETH', '1', '0.01'],
    ['SOLANA_SOL', '1', '0.1'],
    ['SOLANA_SOL', '10', undefined],
    ['SOLANA_DEVNET_SOL', '1', '0.1'],
    ['BSC_BNB', '1', '0.01'],
    ['BSC_BNB', '0.1', '0.01'],
    ['MONERO_XMR', '1', '0.1'],
    ['MONERO_XMR', '10', undefined],
    ['TRON_TRX', '100', undefined],
    ['XRP_XRP', '100', undefined],
  ];
  for (const [key, denom, buggy] of cases) {
    const denoms = DENOMS[key];
    const received = taggedFor(key, denom);
    if (buggy !== undefined) assert.equal(oldBuggy(received, denoms), buggy, key + ' old buggy pick');
    const intent = { denomination: denom, expectedAmount: received };
    const r = resolvePoolDenomination(intent, received, denoms);
    assert.equal(r?.denomination, denom, key + ' denom=' + denom + ' received=' + received);
    assert.equal(r?.expectedAmount, received);
  }
});

test('untagged legacy intent (expectedAmount == denomination) resolves its own tier', () => {
  const r = resolvePoolDenomination({ denomination: '0.1', expectedAmount: '0.1' }, '0.1', DENOMS.BITCOIN_BTC);
  assert.equal(r?.denomination, '0.1');
});

test('stored denomination: mismatched received amount refuses (no guest mint)', () => {
  const denoms = DENOMS.BITCOIN_BTC;
  // Deposit tagged for 0.1 intent but intended for a 0.001 intent: exact expectedAmount must match.
  assert.equal(resolvePoolDenomination({ denomination: '0.1', expectedAmount: tagged('0.1') }, tagged('0.001'), denoms), null);
  // Received beyond the +1 window of the stored tier.
  assert.equal(resolvePoolDenomination({ denomination: '0.001', expectedAmount: '1.5' }, '1.5', denoms), null);
  // Received below the stored tier.
  assert.equal(resolvePoolDenomination({ denomination: '0.1', expectedAmount: '0.05' }, '0.05', denoms), null);
  // Stored denomination not in the known list -> refuse (corrupt/tampered row).
  assert.equal(resolvePoolDenomination({ denomination: '5', expectedAmount: tagged('5') }, tagged('5'), denoms), null);
});

test('legacy intent without stored denomination: unique tier in the CAPPED window only', () => {
  // Capped window = smallest tier / 10, so tiers are far apart relative to it:
  // a properly tagged legacy amount lies in exactly one tier's window.
  assert.equal(resolvePoolDenomination({ expectedAmount: taggedFor('TRON_TRX','100') }, taggedFor('TRON_TRX','100'), DENOMS.TRON_TRX)?.denomination, '100');
  assert.equal(resolvePoolDenomination({ expectedAmount: taggedFor('TRON_TRX','10') }, taggedFor('TRON_TRX','10'), DENOMS.TRON_TRX)?.denomination, '10');
  assert.equal(resolvePoolDenomination({ expectedAmount: taggedFor('BITCOIN_BTC','0.1') }, taggedFor('BITCOIN_BTC','0.1'), DENOMS.BITCOIN_BTC)?.denomination, '0.1');
  assert.equal(resolvePoolDenomination({ expectedAmount: taggedFor('ETHEREUM_ETH','1') }, taggedFor('ETHEREUM_ETH','1'), DENOMS.ETHEREUM_ETH)?.denomination, '1');
  // No expectedAmount and no stored denomination: no intent binds this amount -- fail closed.
  assert.equal(resolvePoolDenomination({}, '0.1', DENOMS.BITCOIN_BTC), null);
});

test('tag is capped and asset-scaled: an inflated counter can no longer double the ask', () => {
  // The reported case: after ~1000 intents the old k*10^12 tag asked ~0.002 BTC
  // for a 0.001 BTC note. That offset (0.001) is >= the BTC window (0.0001) -> refused.
  const inflated = tagged('0.001', 1000, 10n ** 12n); // OLD scheme step (1e-6), not the new sat step
  assert.equal(resolvePoolDenomination({ denomination: '0.001', expectedAmount: inflated }, inflated, DENOMS.BITCOIN_BTC), null);
  // Boundary: offset just under the window resolves, at the window refuses.
  const justUnder = tagged('0.001', 9999); // 0.00009999 offset < 0.0001 window
  assert.equal(resolvePoolDenomination({ denomination: '0.001', expectedAmount: justUnder }, justUnder, DENOMS.BITCOIN_BTC)?.denomination, '0.001');
  const atWindow = tagged('0.001', 10000); // offset == window
  assert.equal(resolvePoolDenomination({ denomination: '0.001', expectedAmount: atWindow }, atWindow, DENOMS.BITCOIN_BTC), null);
});

test('no intent / garbage amounts fail closed', () => {
  assert.equal(resolvePoolDenomination(null, '0.1', DENOMS.BITCOIN_BTC), null);
  assert.equal(resolvePoolDenomination({ denomination: '0.1', expectedAmount: '0.1' }, 'abc', DENOMS.BITCOIN_BTC), null);
  assert.equal(resolvePoolDenomination({ denomination: 'abc', expectedAmount: '0.1' }, '0.1', DENOMS.BITCOIN_BTC), null);
  // Stored denomination with an empty known-list still validates the window (mint-side defence handles listing).
  assert.equal(resolvePoolDenomination({ denomination: '0.1' }, '0.100001', [])?.denomination, '0.1');
});
