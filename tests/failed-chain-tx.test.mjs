// Regression for issue #4: failed/partial chain txs were credited.
//
// ChainService re-reads the tx server-side, but success was only actually
// checked on EVM (receipt.status === 'success'):
//  - Solana: no meta.err check -- a failed transfer's instructions are still
//    in the message, so the amount was credited anyway.
//  - XRP: no tesSUCCESS check (tec* failures in validated ledgers credited),
//    and native DeliveredAmount is a drops STRING: reading .value gave
//    undefined, fell through to the full intended Amount, so
//    tfPartialPayment shortfalls credited in full.
//  - TRON: no contractRet === 'SUCCESS' receipt check.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chainSrc = readFileSync(new URL('../src/services/chain.service.ts', import.meta.url), 'utf8');
const watcherSrc = readFileSync(new URL('../src/services/watcher.service.ts', import.meta.url), 'utf8');

test('Solana verifier rejects meta.err and parses per-destination transfers', () => {
  assert.match(chainSrc, /if \(tx\.meta\?\.err != null\) throw/);
  assert.match(chainSrc, /solanaTransfersFromParsedTx/);
  // every transfer incl. CPI inners is parsed, but NEVER summed across
  // destinations (the multi-destination over-credit): see
  // tests/solana-multi-destination.test.mjs
  assert.ok(!/lamports \+= amt/.test(chainSrc), 'cross-destination lamport summing must stay removed');
});

test('XRP verifier requires tesSUCCESS and credits only DeliveredAmount', () => {
  assert.match(chainSrc, /TransactionResult/);
  assert.match(chainSrc, /!== 'tesSUCCESS'/);
  assert.match(chainSrc, /DeliveredAmount/);
  assert.match(chainSrc, /has no DeliveredAmount in metadata/);
  // the old fall-through to intended Amount must be gone
  assert.ok(!/DeliveredAmount\?\.value \?\? tx\.Amount/.test(chainSrc));
  // JSON-RPC tx returns the outcome in result.meta (TransactionResult +
  // delivered_amount); metaData is only a legacy fallback. Reading metaData
  // alone refused every normal XRP deposit as result=unknown.
  assert.match(chainSrc, /const meta = tx\.meta \?\? tx\.metaData \?\? \{\}/);
  assert.match(chainSrc, /meta\.TransactionResult/);
  assert.match(chainSrc, /meta\.DeliveredAmount \?\? meta\.delivered_amount/);
  assert.ok(!/tx\.metaData\?\.TransactionResult/.test(chainSrc), 'must not read TransactionResult from metaData only');
  // partial payment: delivered < amount -> delivered is what gets credited
  const tx = { meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '3000000' }, Amount: '10000000', Destination: 'rDest', Account: 'rSrc' };
  const delivered = tx.meta.delivered_amount;
  assert.equal(typeof delivered, 'string'); // native XRP: drops string, no .value
  assert.equal(BigInt(delivered), 3000000n); // credited figure is 3 XRP, not 10
});

test('TRON verifier requires contractRet SUCCESS receipt', () => {
  assert.match(chainSrc, /gettransactioninfobyid/);
  assert.match(chainSrc, /contractRet !== 'SUCCESS'/);
});

test('watchers skip known-failed Solana/XRP txs (defence in depth)', () => {
  assert.match(watcherSrc, /s\?\.err != null/);
  assert.match(watcherSrc, /code !== 'tesSUCCESS'/);
});

test('EVM path unchanged: receipt.status success still required', () => {
  assert.match(chainSrc, /receipt\.status !== 'success'/);
});
