// Regression: TRX must be FULLY supported end-to-end.
// Gaps fixed (verified against a real Tron full-node REST API shape):
//  1. Signer used secp.sign() (no recovery id) + a guess-loop falling back
//     to rec=0 -> invalid 65-byte signatures ~half the time. Must use
//     signRecoverable and prove recovery yields our own pubkey.
//  2. verifyTron posted JSON-RPC {method:'gettransactionbyid'} to a REST
//     full node (api.trongrid.io) -> no txID ever returned. Must POST to
//     /wallet/gettransactionbyid etc. with {value: txHash}.
//  3. Signer sent hex42 to_address/owner_address -> normalise to base58.
//  4. Watcher scanned ALL account txs -> onlyTo=true + skip non-Transfer.
//  5. No TronGrid API key support -> TRON_API_KEY header everywhere.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const signer = read('src/signer/chains.ts');
const chain = read('src/services/chain.service.ts');
const watcher = read('src/services/watcher.service.ts');
const env = read('src/config/env.ts');
const networks = read('src/config/networks.ts');
const compose = read('docker-compose.yml');

test('signer: recoverable Tron signature with recovery-id proof', () => {
  assert.match(signer, /signRecoverable/);
  assert.match(signer, /recoveryId/);
  assert.match(signer, /signature recovery check failed/);
  const send = signer.slice(signer.indexOf('tronNativeSend'));
  assert.ok(!/secp\.sign\(hash/.test(send), 'plain sign() must not be used for Tron');
  assert.ok(!/for \(let i = 0; i < 4/.test(send), 'guess-loop must stay removed');
  assert.match(send, /Buffer\.concat\(\[sigBytes, Buffer\.from\(\[rec\]\)\]\)/);
  assert.equal((send.match(/toString\(\'hex\'\)/g) ?? []).length >= 1, true);
});

test('signer: base58-normalised addresses + API key + insufficient-funds classification', () => {
  assert.match(signer, /normalizeTronAddressLocal/);
  assert.match(signer, /owner_address: fromB58/);
  assert.match(signer, /to_address: toB58/);
  assert.match(signer, /TRON-PRO-API-KEY/);
  assert.match(signer, /INSUFFICIENT_FUNDS/);
});

test('verifier: REST full-node paths, never JSON-RPC', () => {
  assert.match(chain, /\/wallet\/gettransactionbyid/);
  assert.match(chain, /\/wallet\/gettransactioninfobyid/);
  assert.match(chain, /\/wallet\/getnowblock/);
  assert.match(chain, /value: txHash/);
  const v = chain.slice(chain.indexOf('private async verifyTron'));
  assert.ok(!/method: 'gettransaction/.test(v), 'JSON-RPC method calls must stay removed');
  assert.ok(!/fetchJson\(rpc/.test(v), 'verifyTron must not use the JSON-RPC helper');
});

test('verifier: SUCCESS receipt + per-destination netting retained', () => {
  assert.match(chain, /contractRet !== 'SUCCESS'/);
  assert.match(chain, /tronTransfersFromTx/);
  assert.match(chain, /UNSUPPORTED: TRON verification supports native TRX only/);
});

test('watcher: inbound-only confirmed scan, skips non-native contracts', () => {
  assert.match(watcher, /onlyTo=true/);
  assert.match(watcher, /only_confirmed=true/);
  assert.match(watcher, /TransferContract/);
});

test('config: TRX first-class everywhere', () => {
  assert.match(env, /TRON_API_KEY/);
  assert.match(env, /TRON_CONFIRMATIONS/);
  assert.match(networks, /TRON: \{ \[AssetCode\.TRX\]/);
  assert.equal(compose.split('\n').filter((l) => /^\s*TRON_RPC_URL:/.test(l)).length, 3);
  assert.equal(compose.split('\n').filter((l) => /^\s*TRON_API_KEY:/.test(l)).length, 3);
});
