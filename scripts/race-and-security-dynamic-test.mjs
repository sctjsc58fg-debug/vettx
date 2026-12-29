/**
 * Read-only runtime checks for the real-custody configuration.
 * Run inside the API container: node scripts/race-and-security-dynamic-test.mjs
 * No fake deposits, wallet keys, or ledger writes are used.
 */
import assert from 'node:assert/strict';
import { Network, AssetCode } from '@prisma/client';
import { isValidAddressForNetwork, normalizeEvmAddress } from '../dist/utils/address.js';
import { NETWORK_ASSETS } from '../dist/config/networks.js';
import { RealWalletProvider } from '../dist/services/wallet.service.js';
import { isNativePair } from '../dist/signer/chains.js';

const API = process.env.API_BASE || 'http://127.0.0.1:3000';
const pass = [];
const fail = [];
function check(name, fn) {
  try { fn(); pass.push(name); console.log('  PASS  ' + name); }
  catch (error) { fail.push(name); console.error('  FAIL  ' + name + ': ' + error.message); }
}
async function request(method, path, body) {
  const response = await fetch(API + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.text() };
}

console.log('\n=== Real Custody Runtime Checks ===\n');
console.log('API_BASE=' + API);
check('runtime cannot select a mock provider', () => assert.equal(process.env.CHAIN_PROVIDER, 'real'));
check('EVM allowlist supports native ETH only on Ethereum and Sepolia', () => {
  assert.deepEqual(NETWORK_ASSETS[Network.ETHEREUM], [AssetCode.ETH]);
  assert.deepEqual(NETWORK_ASSETS[Network.SEPOLIA], [AssetCode.ETH]);
});
check('EVM allowlist supports native BNB only on BSC', () => {
  assert.deepEqual(NETWORK_ASSETS[Network.BSC], [AssetCode.BNB]);
});
check('rejects EVM token assets on EVM networks', () => {
  for (const network of [Network.ETHEREUM, Network.SEPOLIA, Network.BSC]) {
    assert.equal(NETWORK_ASSETS[network].includes(AssetCode.USDC), false);
    assert.equal(NETWORK_ASSETS[network].includes(AssetCode.USDT), false);
  }
});
check('accepts valid EIP-55 and uniform-case EVM addresses', () => {
  assert.equal(isValidAddressForNetwork(Network.ETHEREUM, '0x52908400098527886E0F7030069857D2E4169EE7'), true);
  assert.equal(isValidAddressForNetwork(Network.BSC, '0xde709f2102306220921060314715629080e2fb77'), true);
  assert.equal(normalizeEvmAddress('0xde709f2102306220921060314715629080e2fb77'), '0xde709f2102306220921060314715629080e2fb77');
});
check('rejects invalid EVM length and bad mixed-case checksum', () => {
  assert.equal(isValidAddressForNetwork(Network.ETHEREUM, '0x1234'), false);
  assert.equal(isValidAddressForNetwork(Network.ETHEREUM, '0x52908400098527886E0F7030069857D2E4169Ee7'), false);
});

check('custodial escrow availability is explicit (signer configured in this runtime)', () => {
  const provider = new RealWalletProvider();
  if (process.env.SIGNER_ENABLED === 'true' && process.env.SIGNER_URL) {
    provider.assertEscrowAvailable(); // must not throw: remote signer configured
  } else if (!process.env.WALLET_MASTER_SECRET) {
    assert.throws(() => provider.assertEscrowAvailable(), /Escrow unavailable/);
  }
});
check('token send pairs fail closed as UNSUPPORTED at the signer layer', () => {
  assert.equal(isNativePair(Network.TRON, AssetCode.USDT), false);
  assert.equal(isNativePair(Network.SOLANA, AssetCode.USDT), false);
  assert.equal(isNativePair(Network.SEPOLIA, AssetCode.ETH), true);
  assert.equal(isNativePair(Network.TRON, AssetCode.TRX), true);
});

for (const [name, path] of [['health', '/health'], ['readiness', '/ready']]) {
  try {
    const result = await request('GET', path);
    assert.equal(result.status, 200, name + ' should return 200, got ' + result.status);
    pass.push(name + ' endpoint');
    console.log('  PASS  ' + name + ' endpoint');
  } catch (error) { fail.push(name + ' endpoint'); console.error('  FAIL  ' + name + ' endpoint: ' + error.message); }
}
for (const [name, path, body] of [
  ['deposit intent', '/api/escrow/wallet/top-up-intent', { network: 'ETHEREUM', asset: 'ETH' }],
  ['withdrawal', '/api/escrow/wallet/withdrawals', { network: 'ETHEREUM', asset: 'ETH', amount: '0.01', toAddress: '0x0000000000000000000000000000000000000001', idempotencyKey: 'dynamic-unauth-check-001' }],
]) {
  try {
    const result = await request('POST', path, body);
    assert.equal(result.status, 401, name + ' must require auth, got ' + result.status + ': ' + result.body.slice(0, 180));
    pass.push(name + ' route requires authentication');
    console.log('  PASS  ' + name + ' route requires authentication');
  } catch (error) { fail.push(name + ' route auth'); console.error('  FAIL  ' + name + ' route auth: ' + error.message); }
}

console.log('\n--- Summary ---');
console.log('PASS: ' + pass.length);
console.log('FAIL: ' + fail.length);
if (fail.length) process.exit(1);
console.log('No chain transfer was simulated. Live EVM verification requires RPC URLs; escrow release remains disabled until on-chain custody is implemented.');
