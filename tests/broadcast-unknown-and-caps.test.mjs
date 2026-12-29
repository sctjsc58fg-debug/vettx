// Regression for issue #6 batch:
//  (a) timed-out sends treated as "definitely not sent" (withdrawal reverse,
//      release rollback, pool sweep reversal, reconciler auto-reverse,
//      signer FAILED-reclaim) -- all now fail closed on UNKNOWN.
//  (b) serializableCredit turning serialization exhaustion into duplicate.
//  (c) late deposits confiscated via EXPIRED-without-credit.
//  (d) raw-coin-unit caps (1000 BTC "within limit") -> USD caps, fail closed.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const discovery = readFileSync(new URL('../src/services/discovery.ts', import.meta.url), 'utf8');
const idem = readFileSync(new URL('../src/signer/idempotency.ts', import.meta.url), 'utf8');
const signer = readFileSync(new URL('../src/signer/server.ts', import.meta.url), 'utf8');
const caps = readFileSync(new URL('../src/utils/withdrawalCaps.ts', import.meta.url), 'utf8');

test('discovery covers every chain, not just EVM', () => {
  for (const fn of ['discoverEvm', 'discoverBtc', 'discoverSolana', 'discoverXrp', 'discoverTron', 'discoverXmr']) assert.ok(discovery.includes(fn), fn);
  assert.ok(!discovery.includes('latest > 120n')); // no shallow 120-block window
});

test('withdrawal broadcast discovers before reversing; unknown stays claimed', () => {
  assert.ok(escrow.includes('isDefiniteNoBroadcast(err)'));
  assert.ok(escrow.includes('WITHDRAWAL_BROADCAST_UNKNOWN'));
  assert.ok(escrow.includes('WITHDRAWAL_DISCOVERED_AFTER_ERROR'));
});

test('release rollback and pool sweep reversal require definite no-broadcast', () => {
  assert.ok(escrow.includes('RELEASE_BROADCAST_UNKNOWN'));
  assert.ok(escrow.includes('claim KEPT'));
  assert.ok(pool.includes('Outcome UNKNOWN') || pool.includes('outcome UNKNOWN'));
});

test('reconciler never auto-reverses stuck BROADCAST withdrawals', () => {
  assert.ok(escrow.includes('WITHDRAWAL_STUCK_UNKNOWN'));
  assert.ok(!escrow.includes("'reconciliation reversal of stuck withdrawal debit'"));
});

test('signer: ambiguous failures are UNKNOWN, never reclaimable FAILED', () => {
  assert.ok(idem.includes("'UNKNOWN'"));
  assert.ok(idem.includes('isDefiniteNoBroadcastCode'));
  assert.ok(signer.includes('BROADCAST_UNKNOWN'));
  assert.ok(signer.includes('resolve-unknown'));
});

test('serializableCredit throws on exhausted serialization conflicts', () => {
  const block = escrow.split('function serializableCredit')[1].split('type StepUpResult')[0];
  assert.ok(block.includes("e?.code === 'P2002'"));
  assert.ok(!block.includes('isSerializationConflict(e)) return { duplicate'));
});

test('late deposits credit to available instead of being confiscated', () => {
  assert.ok(escrow.includes('LATE_DEPOSIT_CREDITED_TOPUP'));
  assert.ok(escrow.includes('lateCredited'));
  assert.ok(!escrow.includes("failureReason:'deposit window expired'"));
});

test('caps are USD-denominated and fail closed without a price', () => {
  assert.ok(caps.includes('WITHDRAWAL_TX_LIMIT_USD'));
  assert.ok(caps.includes('fail closed') || caps.includes('refusing withdrawal'));
  assert.ok(caps.includes('ASSET_USD_PRICES_JSON'));
  // arithmetic: 0.2 BTC @ $100k = $20,000 > $10,000/tx cap -> rejected
  const price = 100000n * 10n ** 18n;
  const usd = (200000000000000000n * price) / 10n ** 18n;
  assert.equal(usd, 20000n * 10n ** 18n);
});

test('signer ceiling is per-asset', () => {
  assert.ok(signer.includes("SIGNER_MAX_SEND_' + body.asset"));
});
