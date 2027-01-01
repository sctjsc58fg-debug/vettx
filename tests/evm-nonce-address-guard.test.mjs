// Regression: EVM sends after an address's first tx were signed with no nonce
// (viem's signTransaction does not fetch one -> nonce 0, rejected on-chain),
// and deposit matching compared raw lowercase RPC addresses against checksummed
// DB rows, so verified EVM deposits found no owner/intent.
// Fix invariants:
//   - evmNativeSendVia reads the PENDING nonce and sets txParams.nonce BEFORE
//     signTransaction; the lookup is pre-sign (BROADCAST_FAILED) so failover
//     across RPC providers still works and nothing is signed on failure;
//   - verifyEvmVia returns canonical EIP-55 checksummed toAddress/fromAddress;
//   - escrow deposit-address lookups are case-insensitive for EVM networks
//     only (base58 chains stay case-sensitive).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chains = readFileSync(new URL('../src/signer/chains.ts', import.meta.url), 'utf8');
const chainSvc = readFileSync(new URL('../src/services/chain.service.ts', import.meta.url), 'utf8');
const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');

const fn = (src, start, end) => {
  const s = src.indexOf(start);
  assert.ok(s >= 0, 'missing ' + start);
  const e = src.indexOf(end, s + start.length);
  assert.ok(e > s, 'missing end marker ' + end);
  return src.slice(s, e);
};

test('EVM send fetches a pending nonce and sets it before signing', () => {
  const body = fn(chains, 'async function evmNativeSendVia(', '// Genesis-hash cluster identity');
  const nonceRead = body.indexOf("pub.getTransactionCount({ address: account.address, blockTag: 'pending' })");
  const setNonce = body.indexOf('txParams.nonce = nonce;');
  const sign = body.indexOf('wallet.signTransaction(txParams as never)');
  const onSigned = body.indexOf('await args.onSigned?.(signedHash)');
  assert.ok(nonceRead > 0, 'reads the pending nonce');
  assert.ok(setNonce > nonceRead, 'assigns txParams.nonce from the lookup');
  assert.ok(sign > setNonce, 'nonce is set before signTransaction');
  assert.ok(onSigned > sign, 'nonce lookup precedes signing and onSigned');
  // Pre-sign failure: wrapped as BROADCAST_FAILED, thrown before onSigned so
  // the caller may fail over to another RPC provider.
  const lookupBlock = body.slice(body.lastIndexOf('try {', nonceRead), setNonce);
  assert.ok(lookupBlock.includes("code: 'BROADCAST_FAILED'"), 'nonce lookup failure is retryable pre-sign');
  assert.ok(!lookupBlock.includes('onSigned'), 'no signed hash persisted on nonce failure');
});

test('EVM verification returns canonical checksummed addresses', () => {
  const helper = fn(chainSvc, 'function canonicalEvmAddress(', 'async function tronPost');
  assert.ok(helper.includes('/^0x[0-9a-fA-F]{40}$/'), 'validates 20-byte hex');
  assert.ok(helper.includes('getAddress(value.toLowerCase() as Address)'), 'checksums lowercase RPC hex');
  const body = fn(chainSvc, 'private async verifyEvmVia(', 'private async verifySolana(');
  assert.ok(body.includes('const toAddress = canonicalEvmAddress(tx.to);'), 'canonicalises recipient');
  assert.ok(body.includes('const fromAddress = canonicalEvmAddress(tx.from);'), 'canonicalises sender');
  assert.ok(/return \{[^}]*toAddress,/.test(body), 'returns canonical toAddress');
  assert.ok(/fromAddress \};/.test(body), 'returns canonical fromAddress');
  assert.ok(!/toAddress: tx\.to/.test(body), 'never returns raw RPC lowercase address');
});

test('escrow deposit lookups are case-insensitive for EVM networks only', () => {
  const helper = fn(escrow, 'const EVM_ADDRESS_NETWORKS', 'type Actor =');
  assert.ok(helper.includes('new Set<Network>([Network.SEPOLIA, Network.ETHEREUM, Network.BSC])'), 'only EVM networks');
  assert.ok(helper.includes("mode: 'insensitive' as const"), 'case-insensitive filter');
  assert.ok(helper.includes(': address;'), 'plain exact match for non-EVM chains');
  assert.ok(!/Network\.(SOLANA|TRON|XRP|BITCOIN|MONERO)/.test(helper), 'base58 chains stay case-sensitive');
  // Every exact depositAddress address lookup in the scan/claim paths goes through the helper.
  const lookupCount = (escrow.match(/depositAddress\.findFirst\(\{ where: \{[^}]*address: /g) ?? []).length;
  const filteredCount = (escrow.match(/depositAddress\.findFirst\(\{ where: \{[^}]*address: addressFilter\(/g) ?? []).length;
  assert.ok(lookupCount >= 5, 'expected deposit lookups present');
  assert.equal(filteredCount, lookupCount, 'all deposit address lookups use addressFilter');
  assert.ok(escrow.includes('addressFilter(a.network, verified.toAddress)'), 'claim path filters by network');
  assert.ok(escrow.includes('addressFilter(t.network, verified.toAddress)'), 'scan path filters by network');
  assert.ok(!/address: verified\.toAddress/.test(escrow), 'no raw exact EVM address comparisons remain');
});
