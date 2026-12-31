// Regression: XRP signing must spend from the DEPOSIT address, i.e. the
// address utils/address.ts derives from the raw secp256k1 key
// (xrpAddressFromPubkey(pointFromScalar(key))).
//
// The old signer used Wallet.fromEntropy(privateKeyBuffer): that expects a
// 16-byte seed, treats the key as entropy and derives a DIFFERENT
// keypair/address - and at the real 32-byte key length it throws outright.
// Both failure modes are pinned here against the live xrpl library, plus
// the fixed raw-key construction: exact address match, signature
// self-verification, and fail-closed guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import * as secp from 'tiny-secp256k1';
import { Wallet } from 'xrpl';
import HDKeyPkg from 'hdkey';
import { xrpWalletFromPrivateKey, xrpSignPayment } from '../src/utils/xrpWallet.mjs';

const HDKey = HDKeyPkg.HDKey ?? HDKeyPkg.default ?? HDKeyPkg;

// Deposit-side derivation, mirrored from src/utils/address.ts
// (xrpAddressFromPubkey + base58Encode with the Ripple dictionary).
const XRP_B58 = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';
function base58Encode(buf, alphabet) {
  let n = BigInt('0x' + buf.toString('hex'));
  let out = '';
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  let zeros = 0; while (zeros < buf.length && buf[zeros] === 0) zeros++;
  return alphabet.charAt(0).repeat(zeros) + out;
}
function depositAddressForKey(priv) {
  const pub = Buffer.from(secp.pointFromScalar(priv, true));
  const acctId = createHash('ripemd160').update(createHash('sha256').update(pub).digest()).digest();
  const payload = Buffer.concat([Buffer.from([0x00]), acctId]);
  const c2 = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
  return base58Encode(Buffer.concat([payload, c2.subarray(0, 4)]), XRP_B58);
}
function testKey(label) { return createHash('sha256').update(label).digest(); }

test('OLD BUG pinned: fromEntropy(raw 32-byte key) throws; 16-byte entropy derives a DIFFERENT address', () => {
  const priv = testKey('xrp-test');
  assert.throws(() => Wallet.fromEntropy(priv, {}, 'secp256k1'), /entropy must be exactly 16 bytes/);
  const wrong = Wallet.fromEntropy(priv.subarray(0, 16), { algorithm: 'ecdsa-secp256k1' });
  const expected = depositAddressForKey(priv);
  assert.notEqual(wrong.classicAddress, expected);
  console.log('  old fromEntropy address:', wrong.classicAddress, '| deposit address:', expected);
});

test('FIXED: raw-key Wallet construction reproduces the deposit address exactly', () => {
  for (const label of ['xrp-test', 'user-1', 'pool-hot-wallet']) {
    const priv = testKey(label);
    const parts = xrpWalletFromPrivateKey(priv);
    assert.equal(parts.classicAddress, depositAddressForKey(priv), label);
    assert.equal(parts.publicKeyHex, Buffer.from(secp.pointFromScalar(priv, true)).toString('hex').toUpperCase());
    assert.equal(parts.privateKeyHex, '00' + priv.toString('hex').toUpperCase());
  }
});

test('FIXED: HD deriveKeys() path (deposit address) and signer wallet agree', () => {
  // Mirror utils/address.ts deriveKeys(): baseSeed is bip39(home secret),
  // userSeed = HMAC-SHA512(baseSeed, 'p2p-user:<userId>'), XRP node at
  // m/44'/144'/0'/0/0, address = xrpAddressFromPubkey(pub). The signer gets
  // exactly keys.xrpPrivateKey + keys.address, so construction must not throw.
  const baseSeed = createHash('sha512').update('test-master-secret-for-xrp').digest();
  for (const userId of ['user-alice', 'user-bob']) {
    const userSeed = createHmac('sha512', baseSeed).update('p2p-user:' + userId).digest();
    const node = HDKey.fromMasterSeed(userSeed).derive("m/44'/144'/0'/0/0");
    const priv = Buffer.from(node.privateKey);
    const depositAddress = depositAddressForKey(priv);
    const parts = xrpWalletFromPrivateKey(priv, depositAddress); // throws if mismatched
    assert.equal(parts.classicAddress, depositAddress);
  }
});

test('FIXED: signs a Payment the wallet itself verifies', () => {
  const priv = testKey('xrp-test');
  const { wallet, classicAddress } = xrpWalletFromPrivateKey(priv, depositAddressForKey(priv));
  const signed = xrpSignPayment(wallet, {
    TransactionType: 'Payment', Account: classicAddress,
    Destination: 'r9cZA1mLK5R5Am25ArfXFmqgNwjZgnfk59', Amount: '1000000',
    Fee: '10', Sequence: 1, Flags: 2147483648,
  });
  assert.match(signed.tx_blob, /^[0-9A-F]+$/);
  assert.match(signed.hash, /^[0-9A-F]{64}$/);
  assert.equal(wallet.verifyTransaction(signed.tx_blob), true);
});

test('guards FAIL CLOSED: bad-length key and account mismatch throw definite UNSUPPORTED', () => {
  assert.throws(() => xrpWalletFromPrivateKey(testKey('xrp-test').subarray(0, 16)), (e) => e.code === 'UNSUPPORTED' && /32 bytes/.test(e.message));
  assert.throws(() => xrpWalletFromPrivateKey(testKey('xrp-test'), 'rAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), (e) => e.code === 'UNSUPPORTED' && /mismatch/.test(e.message));
  assert.throws(() => xrpWalletFromPrivateKey(Buffer.alloc(32, 0)), (e) => e.code === 'UNSUPPORTED');
});

test('wiring: chains.ts no longer calls fromEntropy on the private key', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/signer/chains.ts', import.meta.url), 'utf8');
  assert.ok(!/fromEntropy\(/.test(src), 'chains.ts must not call Wallet.fromEntropy(...)');
  assert.match(src, /xrpWalletFromPrivateKey\(args\.privateKey, args\.account\)/);
  assert.match(src, /xrpSignPayment\(wallet/);
});
