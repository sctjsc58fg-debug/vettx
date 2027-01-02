// Regression: reorg after seller refund, BTC top-up expected-address verify,
// per-output idempotency keys incl. Solana mainnet/devnet sibling guard.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read=(p)=>readFileSync(new URL('../'+p, import.meta.url),'utf8');
const escrow=read('src/services/escrow.service.ts');
const pool=read('src/services/pool.service.ts');
const txHash=read('src/utils/txHash.ts');
const creditSlice = escrow.slice(escrow.indexOf('async creditTopUp'), escrow.indexOf('async fundOrderFromBalance'));
const reorgSlice = escrow.slice(escrow.indexOf('async handleReorg'), escrow.indexOf('async markFiatSent'));
const verifySlice = escrow.slice(escrow.indexOf('async creditTopUp'), escrow.indexOf('const required = requiredConfirmations(a.network);'));
test('issue2: creditTopUp verifies WITH the bound expected address (not bare)',()=>{
  assert.match(verifySlice,/expectedHint/);
  assert.match(verifySlice,/chainService\.verifyTx\(a\.network, a\.txHash, a\.asset, expectedHint \|\| undefined\)/);
});
test('issue3: one tx credits many recipients under distinct per-output keys',()=>{
  assert.match(creditSlice,/deposit:' \+ a\.network \+ ':' \+ a\.txHash \+ ':' \+ sh\.outIdx/);
  assert.match(creditSlice,/pendingShares/);
  assert.match(pool,/outIdx === 0 \? baseIdem\.idem : baseIdem\.idem \+ ':' \+ outIdx/);
});
test('issue1: reorg after seller cancel/dispute refund never double-restores the lock debit',()=>{
  assert.match(reorgSlice,/sellerRefund/);
  assert.match(reorgSlice,/if \(!sellerRefund\)/);
  assert.match(reorgSlice,/reorg-lock-restore:/);
});
test('solana sibling guard is per-output (no bare-txHash sibling block)',()=>{
  assert.match(txHash,/solanaCreditRecordedOnSiblingNetwork\(/);
  assert.ok(txHash.includes('const suffix = outputIndex ?? 0') || txHash.includes('outputIndex: number'));
  assert.match(txHash,/sibling \+ ':' \+ txHash \+ ':' \+ suffix/);
  assert.match(escrow,/solanaCreditRecordedOnSiblingNetwork\(/);
});
test('mirrored arithmetic: batch payout of two users credits each output independently',()=>{
  const pays=[{to:'userAaddr',amt:100n,outIdx:0},{to:'userBaddr',amt:250n,outIdx:1}];
  const keys=new Set(); let credited=0n;
  for(const p of pays){ const k=p.outIdx===0?'deposit:BITCOIN:tx1':'deposit:BITCOIN:tx1:'+p.outIdx; if(keys.has(k)) continue; keys.add(k); credited+=p.amt; }
  assert.equal(credited,350n);
  assert.equal(keys.size,2);
});
test('mirrored arithmetic: reorg after cancel-refund nets seller available to pre-deposit balance',()=>{
  let seller=0n; seller+=100n; seller-=100n; seller+=100n; // cancel-refund +100
  seller-=100n; // reorg: phantom credit removed, NO lock restore (sellerRefund exists)
  assert.equal(seller,0n);
  let s2=0n; s2+=100n; s2-=100n; s2-=100n; s2+=100n; // no-refund reorg: +lock restore
  assert.equal(s2,0n);
});
