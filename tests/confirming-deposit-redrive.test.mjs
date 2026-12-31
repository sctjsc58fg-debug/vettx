
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Mirror of src/utils/confirmingDeposit.ts (pure, DB-free) — keep in sync.
function decideConfirmingRedrive(a) {
  if (a.verified === 'ok') return a.confirmations >= a.required ? 'credit' : 'keep-confirming';
  if (a.verified === 'missing' && a.ageMinutes >= a.timeoutMinutes) return 'fail';
  return 'keep';
}
function classifyVerifyFailure(e) {
  const err = e;
  if (err && (String(err.code ?? '') === 'RPC_ERROR' || String(err.name ?? '') === 'RpcOutageError' || /^RPC_ERROR:/.test(String(err.message ?? '')))) return 'rpc-outage';
  const msg = String(err?.message ?? e ?? '');
  if (/not found|reverted|no longer|did not succeed|failed on-chain|double-spend|not.*validated/i.test(msg)) return 'missing';
  if (/RPC|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket|timeout/i.test(msg)) return 'rpc-outage';
  return 'unknown';
}

test('valid tx below threshold: keep CONFIRMING, never fail on age alone', () => {
  // The reported bug: ETH at e.g. 2/12 confirmations, cursor past its block.
  assert.equal(decideConfirmingRedrive({ verified: 'ok', confirmations: 2, required: 12, ageMinutes: 5, timeoutMinutes: 1440 }), 'keep-confirming');
  assert.equal(decideConfirmingRedrive({ verified: 'ok', confirmations: 11, required: 12, ageMinutes: 99999, timeoutMinutes: 1440 }), 'keep-confirming');
});

test('valid tx at/above threshold credits at ANY age (even past timeout)', () => {
  assert.equal(decideConfirmingRedrive({ verified: 'ok', confirmations: 12, required: 12, ageMinutes: 5, timeoutMinutes: 1440 }), 'credit');
  assert.equal(decideConfirmingRedrive({ verified: 'ok', confirmations: 15, required: 15, ageMinutes: 100000, timeoutMinutes: 360 }), 'credit');
});

test('RPC outage / unknown: never FAILED (keep, retry next sweep)', () => {
  for (const v of ['rpc-outage', 'unknown']) {
    assert.equal(decideConfirmingRedrive({ verified: v, confirmations: 0, required: 12, ageMinutes: 100000, timeoutMinutes: 60 }), 'keep');
  }
});

test('definitively missing tx: FAILED only after the confirming timeout', () => {
  assert.equal(decideConfirmingRedrive({ verified: 'missing', confirmations: 0, required: 12, ageMinutes: 4, timeoutMinutes: 1440 }), 'keep');
  assert.equal(decideConfirmingRedrive({ verified: 'missing', confirmations: 0, required: 12, ageMinutes: 1440, timeoutMinutes: 1440 }), 'fail');
  assert.equal(decideConfirmingRedrive({ verified: 'missing', confirmations: 0, required: 3, ageMinutes: 4000, timeoutMinutes: 360 }), 'fail');
});

test('classifyVerifyFailure: outage is never mistaken for on-chain absence', () => {
  assert.equal(classifyVerifyFailure(Object.assign(new Error('RPC_ERROR: getTransaction failed'), { code: 'RPC_ERROR' })), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('RPC HTTP 503')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('fetch failed')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('EVM tx not found')), 'missing');
  assert.equal(classifyVerifyFailure(new Error('EVM tx reverted')), 'missing');
  assert.equal(classifyVerifyFailure(new Error('Solana tx failed on-chain (meta.err={})')), 'missing');
  assert.equal(classifyVerifyFailure(new Error('weird')), 'unknown');
});

test('reconciler no longer fails CONFIRMING rows on age alone (source guard)', () => {
  const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
  assert.match(escrow, /sweepConfirmingDeposits/);
  assert.match(escrow, /decideConfirmingRedrive/);
  assert.doesNotMatch(escrow, /status: DepositStatus\.FAILED, failureReason: 'reconciliation: stale CONFIRMING intent timed out'/);
  // per-network timeout drives the terminal transition
  assert.match(escrow, /confirmingTimeoutMinutes\(intent\.network\)/);
});

test('compose does not override the stuck window back to 5 minutes', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(compose, /RECONCILE_STUCK_MINUTES:\s*\$\{RECONCILE_STUCK_MINUTES:-5\}/);
  assert.match(compose, /DEPOSIT_CONFIRMING_TIMEOUT_MINUTES/);
});

test('pool depositors have a manual claim route (intentId-bound)', () => {
  const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
  assert.match(escrow, /Pool deposit claims must specify intentId/);
});
