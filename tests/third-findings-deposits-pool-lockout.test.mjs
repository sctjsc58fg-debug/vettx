// Regression: third findings batch.
//  A. Deposits that cannot lock escrow (underpaid, second/additional deposit,
//     expired order, disputed/other non-AWAITING_DEPOSIT order) must be CREDITED
//     to the seller's available balance instead of stranding coins on platform
//     deposit addresses.
//  B. An uncredited old pool payment must never be claimed by a newer POOL
//     intent with the same tagged amount: verified on-chain tx time is compared
//     to intent.createdAt in the scanner AND in creditTopUp.
//  C. Five wrong passwords from one client must only lock THAT client/account
//     pair, never the account globally (so an admin/real user cannot be locked
//     out by an attacker).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const chain = read('src/services/chain.service.ts');
const escrow = read('src/services/escrow.service.ts');
const lockout = read('src/services/accountLockout.service.ts');
const auth = read('src/services/auth.service.ts');
const authCtl = read('src/controllers/auth.controller.ts');
const inner = read('tests/account-lockout-inner.ts');

const scanSlice = escrow.slice(escrow.indexOf('async handleScanTransfer'), escrow.indexOf('async processVerifiedDeposit('));
const creditSlice = escrow.slice(escrow.indexOf('async creditTopUp'), escrow.indexOf('async fundOrderFromBalance'));
const procSlice = escrow.slice(escrow.indexOf('async processVerifiedDeposit('), escrow.indexOf('async handleReorg('));
const loginSlice = auth.slice(auth.indexOf('async login('), auth.indexOf('async refresh(', auth.indexOf('async login(')));

// ---------- A. all verifiers expose a real on-chain timestamp ----------
test('every chain verifier attaches the on-chain tx timestamp (never guessed when absent)', () => {
  assert.match(chain, /txTimestamp\?: Date;/);
  assert.match(chain, /function parseChainTime\(v: unknown, rippleEpoch = false\)/);
  assert.ok(chain.includes('rippleEpoch ? n + 946684800 : n'), 'ripple epoch offset handled');
  const seg = (start, end) => chain.slice(chain.indexOf(start), end ? chain.indexOf(end) : undefined);
  const segs = {
    evm: seg('private async verifyEvmVia(', 'private async verifySolana('),
    solana: seg('private async verifySolanaVia(', 'private async verifyBtc('),
    btc: seg('private async verifyBtc(', 'private async verifyXrp('),
    xrp: seg('private async verifyXrp(', 'private async verifyXmr('),
    xmr: seg('private async verifyXmr(', 'private async verifyTron('),
    tron: seg('private async verifyTron('),
  };
  for (const [name, s] of Object.entries(segs)) {
    assert.ok(s.length > 100, name + ' slice found');
    assert.ok(s.includes('txTimestamp'), name + ' computes txTimestamp');
    assert.match(s, /txTimestamp\s*[,}]/, name + ' returns txTimestamp');
  }
  assert.ok(segs.evm.includes('getBlock({ blockNumber: receipt.blockNumber })') && segs.evm.includes('parseChainTime(blk?.timestamp)'), 'EVM uses the tx block timestamp');
  assert.ok(segs.solana.includes('parseChainTime(tx.blockTime)'), 'Solana uses tx.blockTime');
  assert.ok(segs.btc.includes('parseChainTime(tx.status?.block_time)'), 'BTC Esplora uses status.block_time');
  assert.ok(segs.btc.includes('parseChainTime(tx.time ?? tx.blocktime)'), 'BTC Core uses tx.time/blocktime');
  assert.ok(segs.xrp.includes('parseChainTime(tx.date, true)'), 'XRP uses ripple-epoch tx.date');
  assert.ok(segs.xmr.includes('parseChainTime(tsRaw)'), 'XMR uses transfer timestamp');
  assert.ok(segs.tron.includes('blockTimeStamp') && segs.tron.includes('raw_data?.timestamp'), 'TRON uses block/raw timestamp');
});

// ---------- B. old pool payment can never be claimed by a newer intent ----------
test('pool scanner only considers intents created at/before the on-chain tx time', () => {
  assert.ok(scanSlice.includes('const txTime = verified.txTimestamp;'), 'scan reads verified tx timestamp');
  assert.ok(scanSlice.includes('const poolCreatedBeforeTx = txTime ? { createdAt: { lte: txTime } } : {};'), 'intents created after the tx are excluded');
  const lines = scanSlice.split('\n');
  const openPool = lines.find((l) => l.includes('const openPool = await prisma.depositIntent.findMany'));
  const perOutPool = lines.find((l) => l.includes('const perOutPool = await prisma.depositIntent.findMany'));
  assert.ok(openPool && openPool.includes('...poolCreatedBeforeTx'), 'whole-tx pool lookup filters by createdAt <= tx time');
  assert.ok(openPool.includes("expectedAmount: new Prisma.Decimal(verified.receivedAmount)"), 'still matched by unique tagged amount');
  assert.ok(perOutPool && perOutPool.includes('...poolCreatedBeforeTx'), 'per-output pool lookup filters by createdAt <= tx time');
  assert.ok(scanSlice.includes('transactions older than the intent are rejected'), 'rejection message mentions old transactions');
});

test('creditTopUp refuses a pool tx older than its intent and leaves the intent open', () => {
  const poolStart = creditSlice.indexOf("if (intent.kind === 'POOL') {");
  const resolveIdx = creditSlice.indexOf('const { resolvePoolDenomination }', poolStart);
  assert.ok(poolStart > 0 && resolveIdx > poolStart, 'pool branch found');
  const guard = creditSlice.slice(poolStart, resolveIdx);
  assert.ok(guard.includes('verified.txTimestamp && intent.createdAt && verified.txTimestamp.getTime() < new Date(intent.createdAt).getTime()'), 'strictly older than intent.createdAt is rejected');
  assert.ok(guard.includes("throw new ValidationError('Transaction is older than the deposit intent"), 'rejects with a clear validation error');
  assert.ok(guard.includes('refusing to credit an old pool payment to a newer intent'));
  assert.ok(!guard.includes('depositIntent.update') && !guard.includes('.ledger('), 'nothing is written before rejecting (fresh intent stays open)');
  const wholePool = creditSlice.slice(poolStart, creditSlice.indexOf('else if (intent.kind', poolStart) > 0 ? creditSlice.indexOf('else if (intent.kind', poolStart) : undefined);
  assert.ok(wholePool.indexOf('verified.txTimestamp') < wholePool.indexOf('resolvePoolDenomination'), 'timestamp guard runs before denomination resolution/minting');
});

// ---------- A. un-lockable deposits are credited, never stranded ----------
test('underpaid deposits credit the received amount to seller available and keep the order awaiting deposit', () => {
  const start = procSlice.indexOf('if (underpaid && order.status === OrderStatus.AWAITING_DEPOSIT) {');
  const end = procSlice.indexOf('// Any deposit for an order that is no longer AWAITING_DEPOSIT', start);
  assert.ok(start > 0 && end > start, 'underpaid branch found');
  const up = procSlice.slice(start, end);
  assert.ok(up.includes('type: LedgerEntryType.DEPOSIT_CREDIT'), 'ledger credit entry written');
  assert.ok(up.includes("account: 'user:' + order.sellerId + ':available'"), 'credited to seller available');
  assert.ok(up.includes('idem: depIdem'), 'per-output idempotency key used (no double credit)');
  assert.ok(up.includes('creditedToAvailable: true'), 'result says credited to available');
  assert.ok(up.includes("action: 'UNDERPAID_DEPOSIT_CREDITED_TOPUP'"), 'audit entry recorded');
  assert.ok(!up.includes('lockToEscrow'), 'escrow is NOT locked for an underpayment');
  assert.ok(!up.includes('OrderStatus.CRYPTO_LOCKED'), 'order stays AWAITING_DEPOSIT');
});

test('expired / disputed / other non-awaiting order deposits are credited to seller available', () => {
  const start = procSlice.indexOf('if (order.status !== OrderStatus.AWAITING_DEPOSIT) {');
  const end = procSlice.indexOf('// credit + lock atomically', start);
  assert.ok(start > 0 && end > start, 'non-awaiting branch found');
  const na = procSlice.slice(start, end);
  assert.ok(na.includes('type: LedgerEntryType.DEPOSIT_CREDIT'));
  assert.ok(na.includes("account: 'user:' + order.sellerId + ':available'"));
  assert.ok(na.includes('idem: depIdem'));
  assert.ok(na.includes('creditedToAvailable: true'));
  assert.ok(na.includes("action: 'LATE_DEPOSIT_CREDITED_TOPUP'"));
  assert.ok(na.includes('orderStatus: order.status'), 'covers disputed/expired/cancelled/released etc.');
  assert.ok(!na.includes('lockToEscrow'), 'escrow is not locked again');
  assert.ok(procSlice.indexOf('lockToEscrow') > end, 'escrow lock path only reachable for AWAITING_DEPOSIT');
  assert.ok(!procSlice.includes("'Order not awaiting deposit (status '"), 'no throw strands deposits');
  // The expired-order branch still credits to available as well.
  const lateStart = procSlice.indexOf('if (nowExpired && args.confirmations >= required) {');
  const lateEnd = procSlice.indexOf('if (args.confirmations < required) {', lateStart);
  assert.ok(lateStart > 0 && lateEnd > lateStart);
  const late = procSlice.slice(lateStart, lateEnd);
  assert.ok(late.includes("account: 'user:' + order.sellerId + ':available'") && late.includes("action: 'LATE_DEPOSIT_CREDITED_TOPUP'"));
});

test('second/additional deposits get their own DepositIntent row and credit path', () => {
  const splitStart = procSlice.indexOf('if (intent.txHash && intent.txHash !== args.txHash) {');
  assert.ok(splitStart > 0, 'different-tx guard present');
  const split = procSlice.slice(splitStart, procSlice.indexOf('const explorer = explorerTxUrl', splitStart));
  assert.ok(split.includes('existingByTx'), 'looks up an existing row for this tx first');
  assert.ok(split.includes('tx.depositIntent.create('), 'creates a dedicated intent row for the additional tx');
  assert.ok(procSlice.indexOf('const existingLedger') < splitStart, 'idempotency check happens before routing');
  assert.ok(procSlice.indexOf('const existingLedger') < procSlice.indexOf('if (underpaid && order.status === OrderStatus.AWAITING_DEPOSIT) {'), 'idempotency check precedes every credit branch');
});

test('scanner routes expired/disputed/closed-order deposits through processVerifiedDeposit', () => {
  assert.ok(scanSlice.includes('const hinted = await prisma.depositIntent.findFirst({ where: { orderId: t.orderId'), 'explicit order context falls back to that order\'s intent in ANY status');
  assert.match(scanSlice, /if \(hinted\?\.orderId\)\s+return this\.processVerifiedDeposit\(/);
  const closedIdx = scanSlice.indexOf('const closedOrderIntent = await prisma.depositIntent.findFirst(');
  assert.ok(closedIdx > 0, 'owner-address fallback query present');
  const closedLine = scanSlice.slice(closedIdx, scanSlice.indexOf(';', closedIdx) + 1);
  assert.ok(closedLine.includes('orderId: { not: null }'), 'order-bound intents in any status');
  assert.ok(!closedLine.includes('status:'), 'does not restrict to open statuses (expired/underpaid rows included)');
  assert.match(scanSlice, /if \(closedOrderIntent\?\.orderId\)\s+return this\.processVerifiedDeposit\(/);
});

// ---------- C. login lockout is client-scoped ----------
test('login lockout is scoped to account + requesting client, not global', () => {
  const hStart = lockout.indexOf('export function loginLockoutKey(');
  assert.ok(hStart > 0, 'client-scoped key helper exported');
  const helper = lockout.slice(hStart, lockout.indexOf('}\n', hStart) + 1);
  assert.ok(helper.includes('normalizeKey(accountKey)'), 'account key canonicalized');
  assert.ok(helper.includes("const client = (clientKey ?? '').trim().toLowerCase();"), 'client identity normalized');
  assert.ok(helper.includes("return client ? base + '|client:' + client : base;"), 'key includes client; degrades to base only without one');
  assert.ok(loginSlice.includes("const lockoutKey = loginLockoutKey(accountKey, input.clientIp ?? input.clientKey);"), 'login uses client-scoped key');
  assert.ok(loginSlice.includes("accountLockout.assertNotLocked('login', lockoutKey)"));
  assert.ok(loginSlice.includes("accountLockout.recordFailure('login', lockoutKey)"));
  assert.ok(loginSlice.includes("accountLockout.clear('login', lockoutKey)"));
  assert.ok(authCtl.includes('clientIp: request.ip'), 'controller passes the requesting client IP');
  assert.ok(inner.includes('attacker client cannot lock the account for other clients'), 'behavioral lockout script covers the attack');
  assert.ok(inner.includes("|client:203.0.113.7"), 'behavioral script asserts the scoped lock row');
  assert.ok(inner.includes('no global account-key lock row created'), 'behavioral script asserts no global lock row');
});
