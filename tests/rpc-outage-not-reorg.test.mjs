
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Mirror of src/utils/confirmingDeposit.ts classifyVerifyFailure — keep in sync.
function classifyVerifyFailure(e) {
  const err = e;
  if (err && (String(err.code ?? '') === 'RPC_ERROR' || String(err.name ?? '') === 'RpcOutageError' || /^RPC_ERROR:/.test(String(err.message ?? '')))) return 'rpc-outage';
  const msg = String(err?.message ?? e ?? '');
  if (/\bRPC\b|HTTP \d{3}|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket|timeout|rate.?limit|too many requests/i.test(msg)) return 'rpc-outage';
  if (/not found|reverted|no longer|did not succeed|failed on-chain|double-spend|not.*validated/i.test(msg)) return 'missing';
  return 'unknown';
}
const chain = readFileSync(new URL('../src/services/chain.service.ts', import.meta.url), 'utf8');
const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');

test('BTC/Esplora: only a genuine 404 is "not found"; 429/5xx/transport = outage', () => {
  assert.match(chain, /r\.status === 404/);
  assert.match(chain, /Esplora HTTP ' \+ r\.status/);
  assert.doesNotMatch(chain, /if \(!r\.ok\) throw new Error\('BTC tx not found'\)/);
  assert.equal(classifyVerifyFailure(new Error('RPC_ERROR: Esplora HTTP 429 (not a 404: outage/rate-limit, never proof of absence)')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('BTC tx not found')), 'missing');
});

test('Tron: failed info call is an outage, not a failed tx', () => {
  assert.match(chain, /gettransactioninfobyid failed/);
  assert.match(chain, /no contractRet/);
  assert.doesNotMatch(chain, /tronGetTxInfo\(rpc, txHash\)\.catch\(\(\) => null\)/);
  // a real on-chain failure (info fetched, contractRet present) still refuses
  assert.match(chain, /contractRet !== 'SUCCESS'/);
  assert.equal(classifyVerifyFailure(new Error('RPC_ERROR: TRON RPC HTTP 429 on /wallet/gettransactioninfobyid')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('TRON tx did not succeed (contractRet=REVERT)')), 'missing');
});

test('secondary confirmation lookups fail closed as outages, never fabricate low confirmations', () => {
  // Esplora tip, Tron getnowblock and XRP validated-ledger lookups used to be
  // swallowed (.catch(() => null) / confirms=1), defaulting a real tx to
  // 0-1 confirmations -- which handleReorg/sweep read as "deposit vanished".
  assert.match(chain, /Esplora tip HTTP /);
  assert.match(chain, /TRON getnowblock failed/);
  assert.match(chain, /XRP validated ledger lookup failed/);
  assert.doesNotMatch(chain, /fetch\(esploraBase \+ '\/blocks\/tip\/height'\)\.catch/);
  assert.doesNotMatch(chain, /tronGetNowBlock\(rpc\)\.catch/);
  assert.doesNotMatch(chain, /confirms = 1;/);
  assert.equal(classifyVerifyFailure(new Error('RPC_ERROR: Esplora tip HTTP 429 (rate-limit/outage, never proof of absence)')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('RPC_ERROR: TRON getnowblock failed: fetch failed')), 'rpc-outage');
});

test('generic RPC helpers throw RpcOutageError on non-OK (TRON + JSON-RPC + XMR wallet)', () => {
  assert.match(chain, /throw new RpcOutageError\('TRON RPC HTTP '/);
  assert.match(chain, /throw new RpcOutageError\('RPC HTTP '/);
  assert.match(chain, /XMR wallet-RPC get_transfer_by_txid failed/);
  assert.doesNotMatch(chain, /get_transfer_by_txid.*catch\(\(\) => null\)/);
});

test('reorg sweep + handleReorg classify before reversing (never reverse on outage wording)', () => {
  const sweep = escrow.slice(escrow.indexOf('async sweepReorgedDeposits'), escrow.indexOf('async handleTopUpReorg'));
  assert.match(sweep, /classifyVerifyFailure\(e\)/);
  assert.match(sweep, /never reverse/);
  const reorg = escrow.slice(escrow.indexOf('async handleReorg'), escrow.indexOf('async markFiatSent'));
  assert.match(reorg, /classifyVerifyFailure\(e\) !== 'missing'/);
});

test('handleTopUpReorg routes through handleReorg (re-verifies, never reverses blind)', () => {
  const body = escrow.slice(escrow.indexOf('async handleTopUpReorg'), escrow.indexOf('async sweepConfirmingDeposits'));
  assert.match(body, /this\.handleReorg\('', intent\.txHash \?\? txHash\)/);
  assert.match(body, /intent\.orderId/);
  // The old body wrote a REVERSAL directly with no chain re-verification:
  // an RPC outage anywhere upstream would have reversed a real top-up.
  assert.doesNotMatch(body, /LedgerEntryType\.REVERSAL/);
  assert.doesNotMatch(body, /status: DepositStatus\.REORGED/);
});

test('classifier: HTTP/transport wording wins over "not found" substrings', () => {
  assert.equal(classifyVerifyFailure(new Error('RPC HTTP 503 on tx lookup (not found path)')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('HTTP 429 rate limit')), 'rpc-outage');
  assert.equal(classifyVerifyFailure(new Error('EVM tx not found (no receipt)')), 'missing');
  assert.equal(classifyVerifyFailure(Object.assign(new Error('RPC_ERROR: getTransaction failed'), { code: 'RPC_ERROR' })), 'rpc-outage');
});
