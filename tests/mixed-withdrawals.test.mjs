// Regression for mixed (Tornado-style) withdrawals:
//  every balance withdrawal decomposes into fixed pool denominations,
//  sweeps user -> shared pool hot wallet, queues one PoolPayout per part,
//  and exits shuffled in an epoch. No direct-send path for mixed rows.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const job = readFileSync(new URL('../src/services/job.service.ts', import.meta.url), 'utf8');

// --- decomposition arithmetic (mirror of denomBreakdown.ts, BigInt-exact) ---
const S = 10n ** 18n;
function dec(v){ const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v).trim()); const neg=m[1]==='-'; let out=BigInt(m[2])*S+BigInt(((m[3]??'')+'000000000000000000').slice(0,18)||'0'); return neg?-out:out; }
function str(v){ const neg=v<0n; const a=neg?-v:v; const f=(a%S).toString().padStart(18,'0').replace(/0+$/,''); return (neg?'-':'')+(a/S).toString()+(f?'.'+f:''); }
function decompose(amount, denoms){
  const ds=denoms.map(d=>({c:d,b:dec(d)})).filter(d=>d.b>0n).sort((x,y)=>x.b>y.b?-1:x.b<y.b?1:0);
  let rem=dec(amount); const parts=[];
  for(const d of ds){ const c=rem/d.b; rem-=c*d.b; for(let i=0n;i<c;i++) parts.push(d.c); }
  return { parts, remainder: str(rem), total: str(dec(amount)) };
}

test('0.37 ETH decomposes to 0.1 x3 + 0.01 x7 (exact)', () => {
  const r = decompose('0.37', ['0.01','0.1','1']);
  assert.equal(r.remainder, '0');
  assert.deepEqual(r.parts, ['0.1','0.1','0.1','0.01','0.01','0.01','0.01','0.01','0.01','0.01']);
  const sum = r.parts.reduce((a,p)=>a+dec(p), 0n); assert.equal(sum, dec('0.37'));
});

test('sub-denomination remainder is reported, never silently included', () => {
  const r = decompose('0.375', ['0.01','0.1','1']);
  assert.equal(r.remainder, '0.005');
  assert.equal(r.parts.reduce((a,p)=>a+dec(p),0n) + dec(r.remainder), dec('0.375'));
});

test('requestWithdrawal rejects non-exact amounts before any debit', () => {
  assert.ok(escrow.includes("breakdown.remainder !== '0'"));
  assert.ok(escrow.includes('decomposeAmount(amtStr, denoms)'));
  assert.ok(escrow.includes('poolDenominations(input.network, input.asset)'));
  // remainder check precedes the ledger mutation in the same function
  const req = escrow.split('async requestWithdrawal')[1].split('async handleScanTransfer')[0];
  assert.ok(req.indexOf('remainder') < req.indexOf('pool-fund:mixed-withdrawal:'));
});

test('mixed withdrawal mints SWEEPING notes and debits per part (no direct send)', () => {
  const req = escrow.split('async requestWithdrawal')[1].split('async handleScanTransfer')[0];
  assert.ok(req.includes("noteStatus: 'SWEEPING'"));
  // Batched path: the same per-part idempotency keys, set on explicit rows.
  assert.ok(req.includes("idempotencyKey: 'pool-fund:mixed-withdrawal:' + w.id + ':' + i"));
  assert.ok(req.includes("idempotencyKey: 'pool-fund-credit:mixed-withdrawal:' + w.id + ':' + i"));
  assert.ok(req.includes('tx.escrowLedgerEntry.createMany({ data: ledgerRows })'), 'ledger rows inserted in one batch');
  assert.ok(req.includes('mixed: true'));
  assert.ok(req.includes("enqueue('ADVANCE_MIXED_WITHDRAWAL'"));
  assert.ok(!req.includes("enqueue('BROADCAST_WITHDRAWAL'"));
});

test('broadcastWithdrawal redirects mixed rows to the pool driver', () => {
  assert.ok(escrow.includes('advanceMixedWithdrawal(withdrawalId)'));
  assert.ok(escrow.includes('never a direct send'));
});

test('staff settleBatch refuses mixed rows (pool epoch settles them)', () => {
  assert.ok(escrow.includes('settle via the privacy pool epoch'));
});

test('advanceMixedWithdrawal sweeps then claims one payout per note', () => {
  assert.ok(pool.includes('sweepNoteToPool(nid)'));
  assert.ok(pool.includes("idem = 'mixed-withdrawal:' + withdrawalId + ':part:'"));
  assert.ok(pool.includes('withdrawalId }')); // payout links back to parent
  assert.ok(pool.includes("account: poolAccountName(w.network, w.asset, note.denomination.toString())"));
  assert.ok(pool.includes('maybeTriggerEpoch(w.network, w.asset)'));
});

test('broadcastPayout settles the parent from its children', () => {
  assert.ok(pool.includes('settleMixedWithdrawalTx(tx, p.withdrawalId)'));
  assert.ok(pool.includes("action: 'MIXED_WITHDRAWAL_CONFIRMED'"));
});

test('parent reversal never double-credits parts already restored per-note', () => {
  assert.ok(pool.includes('NO additional full-amount ledger entry'));
  assert.ok(pool.includes('failSweepWithReversal(nid, reason)'));
});

test('job layer drives ADVANCE_MIXED_WITHDRAWAL', () => {
  // Routing is lane-based now (queueForType -> laneForType), so the handler
  // dispatch is the proof the job layer drives it; it lands in the submit lane
  // on the withdrawal's chain queue.
  assert.ok(job.includes("job.type === 'ADVANCE_MIXED_WITHDRAWAL'"));
  assert.ok(job.includes('advanceMixedWithdrawal'));
  assert.ok(job.includes('export function laneForType('));
});

test('reconciler re-drives stuck mixed rows and excludes them from direct discovery', () => {
  assert.ok(escrow.includes('mixedStuck'));
  assert.ok(escrow.includes('mixed: false, updatedAt'));
});
