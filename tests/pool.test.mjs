// Pool (fixed-denomination custodial mixer) pure-logic mirrors: denomination
// matching, note mint/spend-once, pool-never-negative, epoch shuffle integrity.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {canonicalAmount, amountsEqual, isListedDenomination, poolAccount, shuffleIds, claimUnspent, ledgerBalance, debitExact, parseDecimalToBigInt, bigintToDecimalString} from '../src/utils/poolMath.mjs';
const DENOMS=['10','100','1000'];
test('denomination matching: exact only, canonical forms equal',()=>{
  assert.equal(isListedDenomination('10',DENOMS),true);
  assert.equal(isListedDenomination('10.0',DENOMS),true);
  assert.equal(isListedDenomination('10.00',DENOMS),true);
  assert.equal(isListedDenomination('11',DENOMS),false);
  assert.equal(isListedDenomination('9.99',DENOMS),false);
  assert.equal(isListedDenomination('100.0001',DENOMS),false);
  assert.equal(isListedDenomination('abc',DENOMS),false);
  assert.equal(canonicalAmount('0.100'), '0.1');
  assert.equal(poolAccount('SEPOLIA','USDT','10.0'),'pool:SEPOLIA:USDT:10');
});
test('note spend-once: second claim of same note fails (double-spend mirror)',()=>{
  const note={status:'UNSPENT'};
  assert.equal(claimUnspent(note),true); assert.equal(note.status,'SPENT');
  assert.equal(claimUnspent(note),false);
  // concurrent-style: only one of two claimants wins
  const n2={status:'UNSPENT'}; const wins=[claimUnspent(n2),claimUnspent(n2)].filter(Boolean).length;
  assert.equal(wins,1);
});
test('pool never negative: debitExact denies overspend, exact debit drains to zero',()=>{
  assert.equal(debitExact(parseDecimalToBigInt('10'),'100'),null);
  assert.equal(debitExact(parseDecimalToBigInt('100'),'100'),0n);
  let bal=parseDecimalToBigInt('200');
  bal=debitExact(bal,'100'); bal=debitExact(bal,'100');
  assert.equal(bigintToDecimalString(bal),'0');
  assert.equal(debitExact(bal,'100'),null);
});
test('pool ledger sums account side only (counter side never counts)',()=>{
  const acc='pool:SEPOLIA:USDT:10';
  const rows=[
    {account:acc,counterAccount:'deposit:tx1',amount:'10',entryType:'DEPOSIT_CREDIT'},
    {account:'user:u1:available',counterAccount:acc,amount:'10',entryType:'DEPOSIT_CREDIT'},
    {account:acc,counterAccount:'pool-payout:p1',amount:'10',entryType:'WITHDRAWAL'},
  ];
  // account-side rows: +10 DEPOSIT_CREDIT, -10 WITHDRAWAL = 0. The middle
  // row (user account, pool as counter) must NOT touch the pool balance.
  assert.equal(bigintToDecimalString(ledgerBalance(rows,acc)),'0');
  assert.equal(bigintToDecimalString(ledgerBalance(rows.slice(0,1),acc)),'10');
});
test('epoch shuffle: same multiset, deterministic per seed, never loses/duplicates',()=>{
  const ids=['a','b','c','d','e','f','g','h'];
  const s=new Uint8Array([1,2,3,4,5,6,7,8,9,10,11,12]);
  const out=shuffleIds(ids,s);
  assert.deepEqual([...out].sort(),[...ids].sort());
  assert.equal(new Set(out).size,ids.length);
  assert.deepEqual(shuffleIds(ids,s),out);
  assert.deepEqual(shuffleIds([],s),[]);
  assert.deepEqual(shuffleIds(['x'],s),['x']);
});
test('multiple notes = multiple exact payouts, never a summed amount',()=>{
  // 3 notes of $10 spend as 3 x $10 pool debits; total pool debit is 3 denominations.
  let bal=parseDecimalToBigInt('30'); const payouts=[];
  for(let i=0;i<3;i++){ const next=debitExact(bal,'10'); assert.notEqual(next,null); bal=next; payouts.push('10'); }
  assert.deepEqual(payouts,['10','10','10']);
  assert.equal(bigintToDecimalString(bal),'0');
  assert.equal(debitExact(bal,'10'),null);
});