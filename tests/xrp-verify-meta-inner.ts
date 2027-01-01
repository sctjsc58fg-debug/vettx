// Behavioral regression: the XRP JSON-RPC `tx` method returns the outcome in
// `result.meta` (both API v1 and v2) with `TransactionResult` and
// `delivered_amount`; `metaData` / `DeliveredAmount` are legacy shapes.
// The verifier used to read only metaData, so every normal deposit failed with
// "result=unknown; refusing to credit". Run with tsx in the dev image:
//   docker compose --profile dev run --rm --no-deps -T dev npx tsx tests/xrp-verify-meta-inner.ts
import assert from 'node:assert/strict';
import { Network } from '@prisma/client';
import { ChainService } from '../src/services/chain.service.js';

const HASH = 'a'.repeat(64);
const DEST = 'rDestAddress0000000000000000000000001';
const SRC = 'rSrcAddress00000000000000000000000001';
let txResult: Record<string, any> = {};

globalThis.fetch = (async (_url: any, init: any) => {
  const body = JSON.parse(String(init?.body ?? '{}'));
  let result: any;
  if (body.method === 'tx') result = txResult;
  else if (body.method === 'ledger') result = { ledger_index: 1000 };
  else throw new Error('unexpected RPC method ' + String(body.method));
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const svc = new ChainService();
const base = () => ({ validated: true, ledger_index: 1000, hash: HASH.toUpperCase(), TransactionType: 'Payment', Destination: DEST, Account: SRC, Amount: '10000000' });
const verify = () => svc.verifyTx(Network.XRP, HASH);

// 1) Normal JSON-RPC tx response: result.meta with lowercase delivered_amount.
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '3000000', AffectedNodes: [] } };
let v = await verify();
assert.equal(v.receivedAmount, '3');
assert.equal(v.toAddress, DEST);
assert.equal(v.fromAddress, SRC);
assert.equal(v.confirmations, 1);
assert.equal(v.txHash, HASH);
console.log('PASS: meta + delivered_amount (normal deposit) accepted');

// 2) Partial payment in API v1 shape: meta.TransactionResult + DeliveredAmount.
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS', DeliveredAmount: '2500000' } };
v = await verify();
assert.equal(v.receivedAmount, '2.5');
console.log('PASS: partial payment meta.DeliveredAmount credits only delivered');

// 3) Legacy metaData shape still accepted (fallback).
txResult = { ...base(), metaData: { TransactionResult: 'tesSUCCESS', DeliveredAmount: '2000000' } };
v = await verify();
assert.equal(v.receivedAmount, '2');
console.log('PASS: legacy metaData fallback still accepted');

// 4) meta wins over a stale legacy metaData block.
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '3000000' }, metaData: { TransactionResult: 'tecFAILED', DeliveredAmount: '9000000' } };
v = await verify();
assert.equal(v.receivedAmount, '3');
console.log('PASS: meta is read before legacy metaData');

// 5) Failed tx in meta: refused even with tesSUCCESS-shaped legacy block.
txResult = { ...base(), meta: { TransactionResult: 'tecUNFUNDED_PAYMENT', delivered_amount: '10000000' }, metaData: { TransactionResult: 'tesSUCCESS', DeliveredAmount: '10000000' } };
await assert.rejects(verify, /did not succeed \(result=tecUNFUNDED_PAYMENT\)/);
console.log('PASS: failed meta.TransactionResult refused');

// 6) Success with no delivered amount: fail closed (never fall back to Amount).
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS' } };
await assert.rejects(verify, /no DeliveredAmount in metadata/);
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS', DeliveredAmount: null, delivered_amount: undefined } };
await assert.rejects(verify, /no DeliveredAmount in metadata/);
console.log('PASS: missing delivered amount refused (no intended-Amount fallback)');

// 7) IOU delivery in meta: refused (native XRP only).
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS', delivered_amount: { currency: 'USD', issuer: 'rIssuer', value: '5' } } };
await assert.rejects(verify, /UNSUPPORTED: XRP verification is native XRP only/);
console.log('PASS: IOU delivered_amount refused');

// 8) Zero delivered drops: refused.
txResult = { ...base(), meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '0' } };
await assert.rejects(verify, /zero drops/);
console.log('PASS: zero delivered drops refused');

// 9) Unvalidated tx: refused.
txResult = { ...base(), validated: false, meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '10000000' } };
await assert.rejects(verify, /not found\/unvalidated/);
console.log('PASS: unvalidated tx refused');

// 10) Missing meta entirely: refused as unknown result.
txResult = base();
await assert.rejects(verify, /did not succeed \(result=unknown\)/);
console.log('PASS: missing meta refused as result=unknown');

console.log('ALL XRP META VERIFICATION CHECKS PASSED');
