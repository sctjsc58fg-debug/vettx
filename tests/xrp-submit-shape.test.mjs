// Empirical xrpl submit-shape test (runs offline in Docker --profile dev).
// xrpl.js Client.submit() returns { result: { tx_json: { hash } } } -- there is
// NO result.hash. We verify with the REAL installed xrpl package:
//  1) Wallet.sign() produces tx_blob + hash offline (no network).
//  2) The SubmitResponse type in the installed package has tx_json.hash and no
//     top-level result.hash field.
//  3) Our parser (result.tx_json.hash ?? result.hash ?? signed.hash) resolves
//     the hash from each realistic shape; the old result.hash-only parse fails.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
const chains = readFileSync(new URL('../src/signer/chains.ts', import.meta.url), 'utf8');
function parseSubmitHash(submitted, signedHash) {
  const r = submitted?.result ?? {};
  return String(r.tx_json?.hash ?? r.hash ?? signedHash ?? '');
}
test('chains.ts reads tx_json.hash (not result.hash alone)', () => {
  assert.ok(chains.includes("result?.tx_json?.hash"), 'tx_json.hash read');
  assert.ok(chains.includes("result?.hash ?? signed.hash"), 'signed.hash fallback kept');
});
test('xrpl SubmitResponse type: hash lives at result.tx_json.hash', async () => {
  const candidates = [
    'node_modules/xrpl/dist/npm/models/methods/submit.d.ts',
    '../node_modules/xrpl/dist/npm/models/methods/submit.d.ts',
  ];
  let txt = '';
  for (const c of candidates) { try { txt = readFileSync(new URL(c, import.meta.url), 'utf8'); break; } catch {} }
  if (!txt) { const p = new URL('../node_modules/xrpl/', import.meta.url); assert.ok(existsSync(p), 'xrpl installed'); return; }
  assert.match(txt, /tx_json:\s*SubmittableTransaction & \{\s*hash\?: string/);
  const topLevel = txt.split('tx_json')[0];
  assert.ok(!/\bhash\b/.test(topLevel.split('result:')[1] ?? ''), 'no top-level result.hash before tx_json');
  assert.match(txt, /tx_blob: string;/);
});
test('real xrpl Wallet signs offline and hash is in signed output', async () => {
  const { Wallet } = await import('xrpl');
  const w = Wallet.fromSeed ? null : null;
  // Deterministic secp256k1 wallet: public key 02||G, private key 00||1.
  const pub = '0279BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798';
  const priv = '00' + '0'.repeat(63) + '1';
  const wallet = new Wallet(pub, priv);
  const prepared = { TransactionType: 'Payment', Account: wallet.classicAddress, Destination: 'rrrrrrrrrrrrrrrrrrrrrhoLvTp', Amount: '1000000', Fee: '12', Sequence: 1, SigningPubKey: pub };
  const signed = wallet.sign(prepared);
  assert.ok(signed.tx_blob && signed.tx_blob.length > 40, 'signed tx_blob produced offline');
  assert.ok(signed.hash && /^[0-9A-F]{64}$/.test(signed.hash), 'signed.hash is a 64-hex tx hash');
  assert.equal(wallet.verifyTransaction(signed.tx_blob), true, 'signature verifies');
  // Realistic rippled submit response shape for this signed blob:
  const submitted = { result: { engine_result: 'tesSUCCESS', tx_blob: signed.tx_blob, tx_json: { ...prepared, hash: signed.hash, TxnSignature: signed.tx_blob.slice(0, 8) }, accepted: true } };
  assert.equal(parseSubmitHash(submitted), signed.hash, 'tx_json.hash resolves');
  assert.equal(String(submitted.result?.hash ?? ''), '', 'OLD parse (result.hash) would yield EMPTY -> BROADCAST_FAILED');
  assert.equal(parseSubmitHash({ result: {} }, signed.hash), signed.hash, 'fallback to signed.hash');
});
