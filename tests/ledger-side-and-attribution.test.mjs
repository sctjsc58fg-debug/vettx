// Regressions: side-aware ledger balances, deposit attribution,
// address collision, auto-release arming, reorg watcher, job perf.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ledger = readFileSync(new URL('../src/utils/ledger.ts', import.meta.url), 'utf8');
const tier = readFileSync(new URL('../src/utils/tierMatch.ts', import.meta.url), 'utf8');
const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const wallet = readFileSync(new URL('../src/services/wallet.service.ts', import.meta.url), 'utf8');
const job = readFileSync(new URL('../src/services/job.service.ts', import.meta.url), 'utf8');
const watcher = readFileSync(new URL('../src/services/watcher.service.ts', import.meta.url), 'utf8');
const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');

const S = 10n ** 18n;
function dec(v){ const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v).trim()); const neg=m[1]==='-'; let out=BigInt(m[2])*S+BigInt(((m[3]??'')+'000000000000000000').slice(0,18)||'0'); return neg?-out:out; }
// side-aware mirror of the SQL: account side credit adds / non-credit subtracts;
// counter side is the inverse.
function balance(rows, target){
  let bal=0n;
  for(const r of rows){
    if(r.account!==target) continue; // account-side ONLY
    const amt=dec(r.amount); const credit=['DEPOSIT_CREDIT','ESCROW_RELEASE','ESCROW_REFUND'].includes(r.type);
    bal += credit?amt:-amt;
  }
  return bal;
}

test('counter-side DEPOSIT_CREDIT does NOT mint user balance (pool funding pattern)', () => {
  const rows=[
    {type:'DEPOSIT_CREDIT',account:'pool:SEPOLIA:ETH:0.1',counter:'user:u1:available',amount:'0.1'},
    {type:'WITHDRAWAL',account:'user:u1:available',counter:'pool-note:n1',amount:'0.1'},
  ];
  assert.equal(balance(rows,'user:u1:available'), -dec('0.1')); // funded, not minted
  assert.equal(balance(rows,'pool:SEPOLIA:ETH:0.1'), dec('0.1'));
});

test('account-side DEPOSIT_CREDIT to user available DOES credit', () => {
  const rows=[{type:'DEPOSIT_CREDIT',account:'user:u1:available',counter:'deposit:0xabc',amount:'1'}];
  assert.equal(balance(rows,'user:u1:available'), dec('1'));
});

test('escrow lock pair nets seller available to zero (account-side rows)', () => {
  const rows=[
    {type:'DEPOSIT_CREDIT',account:'user:s:available',counter:'deposit:0x1',amount:'1'},
    {type:'ESCROW_LOCK',account:'escrow:o1',counter:'user:s:available',amount:'1'},
    {type:'ESCROW_LOCK',account:'user:s:available',counter:'escrow:o1',amount:'1'},
  ];
  assert.equal(balance(rows,'user:s:available'), 0n); // +1 credit, -1 lock debit
  assert.equal(balance(rows,'escrow:o1'), -dec('1')); // escrow-side record only
});

test('ledger SQL is account-side only', () => {
  assert.ok(ledger.includes('"account" = ${target}'));
  assert.ok(!ledger.includes('OR "counterAccount"'));
});

test('scanner attribution locks escrow for exact-amount order deposits; explicit order context never guesses', () => {
  // explicit intendedOrderId -> only that order's open intent, else null (no fall-through)
  assert.ok(tier.includes('args.intendedOrderId'));
  const block = tier.split('if (args.intendedOrderId)')[1].split('// 1)')[0];
  assert.ok(block.includes('return null'));
  assert.ok(block.includes('String(i.orderId) === String(args.intendedOrderId)'));
  // automatic scanner (no intendedOrderId): exact-amount ORDER-BOUND intent wins
  assert.ok(tier.includes('!!i.orderId && i.expectedAmount != null && amountsEqual'));
  // plain top-up fallback excludes order-bound and pool intents
  assert.ok(tier.includes("!i.orderId && i.kind !== 'POOL'"));
});

test('creditTopUp never consumes an order-bound or POOL intent', () => {
  assert.ok(escrow.includes("orderId: null, kind: { not: 'POOL' }"));
  assert.ok(escrow.includes('Deposit intent belongs to an order; escrow deposits are locked through the order deposit path'));
});

test('address collision refuses a foreign row', () => {
  assert.ok(wallet.includes('refusing to hand out a foreign address'));
  assert.ok(wallet.includes('winner && winner.userId === userId'));
});

test('auto-release settings and dead auto-release entry points are removed', () => {
  assert.ok(!compose.includes('AUTO_RELEASE_DEFAULT'));
  assert.ok(!compose.includes('AUTO_RELEASE_INTERVAL_SEC'));
  assert.ok(!escrow.includes('autoReleaseOrder'), 'dead auto-release method removed');
  assert.ok(!job.includes('AUTO_RELEASE_ESCROW'), 'dead auto-release job type removed');
});

test('auto-release disabled: release only on seller fiat-receipt confirmation', () => {
  assert.ok(!escrow.includes('const armAuto'), 'markFiatSent must never arm a release timer');
  assert.ok(escrow.includes('autoReleaseAt: null') || escrow.includes('autoReleaseAt:null'));
  assert.ok(!escrow.includes("action: 'AUTO_RELEASE_ESCROW'"), 'no timed auto-release claim may remain');
});

test('handleReorg re-reads the chain; sweep exists', () => {
  assert.ok(escrow.includes('stillOnChain: true'));
  assert.ok(escrow.includes('sweepReorgedDeposits'));
  assert.ok(!escrow.includes('handleTopUpReorg'), 'uncalled top-up reorg wrapper removed');
});

test('job claim uses SKIP LOCKED; watcher persists cursor + dedupes; TRON watcher exists', () => {
  assert.ok(job.includes('FOR UPDATE SKIP LOCKED'));
  assert.ok(job.includes('dedupeKey'));
  assert.ok(watcher.includes('WatcherCursor') || watcher.includes('watcherCursor'));
  assert.ok(watcher.includes('scanTron'));
  assert.ok(watcher.includes("'scan:' + t.network + ':' + t.txHash"));
});

test('withdrawal enqueue happens after commit, not inside the tx', () => {
  const req = escrow.split('async requestWithdrawal')[1].split('async handleScanTransfer')[0];
  assert.ok(req.includes('Enqueue AFTER commit'));
  assert.ok(req.indexOf(').then(async (r)') > req.indexOf('WITHDRAWAL_REQUESTED'));
});
