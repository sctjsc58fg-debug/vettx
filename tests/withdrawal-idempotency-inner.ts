/**
 * Behavioral checks: replaying a mixed withdrawal with the SAME idempotencyKey
 * must return the original result (never an error), move no money twice, and
 * a concurrent same-key request must converge on the single winner. Runs
 * against an ISOLATED Postgres schema:
 *   docker compose --profile dev run --rm --no-deps -T dev sh tests/run-withdrawal-idempotency.sh
 */
import prisma from '../src/utils/prisma.js';
import { EscrowService } from '../src/services/escrow.service.js';
import { env } from '../src/config/env.js';
import { ValidationError } from '../src/utils/errors.js';
import { poolNetworkFeeFor } from '../src/utils/money.js';
import { parseDecimalToBigInt, bigintToDecimalString } from '../src/utils/money.js';
import { poolAccountName } from '../src/config/networks.js';

const escrow = new EscrowService();
let passed = 0;
function assert(cond: any, msg: string) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); passed++; }
async function expectValidation(fn: () => Promise<any>, pattern: RegExp, label: string) {
  try { await fn(); } catch (e: any) {
    assert(e instanceof ValidationError, label + ': expected ValidationError, got ' + String(e?.message || e));
    assert(pattern.test(String(e.message)), label + ': message was ' + String(e.message));
    return;
  }
  throw new Error('ASSERT FAILED: ' + label + ': expected rejection but succeeded');
}

const TRON_ADDR = 'TN17Pd3duEyfdiys6vQ2FnA1gMfZbaiaVV';
const buyerBalanceKey = (userId: string) => 'user:' + userId + ':available';

async function main() {
  assert(env.TOTP_STEP_UP_REQUIRED === false, 'test runner disables global TOTP step-up for the fixture user');
  const fee = poolNetworkFeeFor('TRX', process.env);
  const debit = bigintToDecimalString(parseDecimalToBigInt('10') + fee);
  const suf = String(Date.now());
  const buyer = await prisma.user.create({ data: { email: 'wi-buyer-' + suf + '@test.local', passwordHash: 'x' } });
  const other = await prisma.user.create({ data: { email: 'wi-other-' + suf + '@test.local', passwordHash: 'x' } });
  const fundUser = async (userId: string, amount: string, tag: string) => {
    await escrow.ensureWalletAccount(userId);
    await prisma.escrowLedgerEntry.create({
      data: {
        userId, entryType: 'DEPOSIT_CREDIT', account: buyerBalanceKey(userId), counterAccount: 'deposit:fixture-' + suf + '-' + tag,
        amount, asset: 'TRX', network: 'TRON', txRef: 'fixture', idempotencyKey: 'wi-preload-' + tag + '-' + suf,
      },
    });
  };
  await fundUser(buyer.id, '50', 'buyer');
  await fundUser(other.id, '50', 'other');
  const bal = (userId: string) => escrow.walletBalance(userId, 'TRON' as any, 'TRX' as any);
  const inputFor = (key: string) => ({ network: 'TRON', asset: 'TRX', amount: '10', toAddress: TRON_ADDR, idempotencyKey: key });

  // ---------- 1. first request creates the mixed withdrawal ----------
  const key1 = 'wi-key-' + suf + '-1';
  const first: any = await escrow.requestWithdrawal(buyer.id, inputFor(key1));
  assert(first.duplicate === false, 'first request is not a duplicate');
  const w1 = first.withdrawal;
  assert(!!w1?.id && w1.mixed === true, 'first result carries the mixed withdrawal');
  assert(Array.isArray(w1.mixingPoolNoteIds) && w1.mixingPoolNoteIds.length === 1, 'first result includes the minted note id');
  assert((await bal(buyer.id)) === bigintToDecimalString(parseDecimalToBigInt('50') - parseDecimalToBigInt(debit)), 'balance debited exactly once (10 + fee)');
  const notes1 = await prisma.poolNote.findMany({ where: { userId: buyer.id } });
  assert(notes1.length === 1 && notes1[0]!.id === w1.mixingPoolNoteIds[0], 'one SWEEPING note minted for the part');
  assert(notes1[0]!.status === 'SWEEPING', 'note starts SWEEPING');
  const ledgers1 = await prisma.escrowLedgerEntry.findMany({ where: { userId: buyer.id } });
  const partDebit1 = ledgers1.find((e) => e.idempotencyKey === 'pool-fund:mixed-withdrawal:' + w1.id + ':0');
  const partCredit1 = ledgers1.find((e) => e.idempotencyKey === 'pool-fund-credit:mixed-withdrawal:' + w1.id + ':0');
  assert(partDebit1?.amount.toString() === debit, 'debit ledger uses pool-fund:mixed-withdrawal:<id>:<i> for denom + fee');
  assert(partCredit1?.amount.toString() === '10', 'pool credit ledger uses pool-fund-credit:mixed-withdrawal:<id>:<i>');
  assert((await prisma.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'withdraw:' + key1 } })) === null, 'the old withdraw:<key> ledger key is indeed never written');
  const ledgerCountAfterFirst = ledgers1.length;
  const auditAfterFirst = await prisma.auditLog.count({ where: { action: 'WITHDRAWAL_REQUESTED', entityId: w1.id } });
  assert(auditAfterFirst === 1, 'one WITHDRAWAL_REQUESTED audit row');

  // ---------- 2. same-key replay returns the original withdrawal, no new money movement ----------
  const replay: any = await escrow.requestWithdrawal(buyer.id, inputFor(key1));
  assert(replay.duplicate === true, 'same-key replay is flagged duplicate');
  assert(replay.withdrawal.id === w1.id, 'replay returns the ORIGINAL withdrawal id');
  assert(replay.withdrawal.mixed === true, 'replay keeps mixed flag');
  assert(JSON.stringify(replay.withdrawal.mixingPoolNoteIds) === JSON.stringify(w1.mixingPoolNoteIds), 'replay returns the original note ids');
  assert((await prisma.withdrawal.count({ where: { idempotencyKey: key1 } })) === 1, 'still exactly one withdrawal row for the key');
  assert((await prisma.poolNote.count({ where: { userId: buyer.id } })) === 1, 'no extra pool note minted on replay');
  assert((await prisma.escrowLedgerEntry.count({ where: { userId: buyer.id } })) === ledgerCountAfterFirst, 'no extra ledger entries on replay');
  assert((await bal(buyer.id)) === bigintToDecimalString(parseDecimalToBigInt('50') - parseDecimalToBigInt(debit)), 'balance unchanged by replay');
  const acct = await prisma.walletAccount.findUniqueOrThrow({ where: { userId: buyer.id } });
  assert(acct.dailyWithdrawn.toString() === '10', 'daily tally charged once');
  assert((await prisma.auditLog.count({ where: { action: 'WITHDRAWAL_REQUESTED', entityId: w1.id } })) === 1, 'no second audit row on replay');

  // ---------- 3. same key from another account is refused, nothing created ----------
  await expectValidation(
    () => escrow.requestWithdrawal(other.id, inputFor(key1)),
    /already used by another account/, 'cross-account key reuse refused');
  assert((await prisma.withdrawal.count({ where: { userId: other.id } })) === 0, 'other account got no withdrawal');
  assert((await prisma.poolNote.count({ where: { userId: other.id } })) === 0, 'other account got no note');
  assert((await bal(other.id)) === '50', 'other account balance untouched');

  // ---------- 4. concurrent same-key requests converge on one withdrawal ----------
  const key2 = 'wi-key-' + suf + '-2';
  const settled = await Promise.allSettled([
    escrow.requestWithdrawal(buyer.id, inputFor(key2)),
    escrow.requestWithdrawal(buyer.id, inputFor(key2)),
  ]);
  assert(settled.every((s) => s.status === 'fulfilled'), 'both concurrent same-key requests succeed: ' + JSON.stringify(settled.map((s) => s.status === 'rejected' ? String((s as any).reason?.message || (s as any).reason) : 'ok')));
  const results = settled.map((s) => (s as PromiseFulfilledResult<any>).value);
  assert(results[0].withdrawal.id === results[1].withdrawal.id, 'concurrent requests return the same withdrawal id');
  assert(results.filter((r) => r.duplicate === true).length === 1 && results.filter((r) => r.duplicate === false).length === 1, 'exactly one winner, one duplicate');
  assert((await prisma.withdrawal.count({ where: { idempotencyKey: key2 } })) === 1, 'concurrent same-key created one row');
  assert((await prisma.poolNote.count({ where: { userId: buyer.id } })) === 2, 'concurrent same-key minted one extra note');
  assert((await bal(buyer.id)) === bigintToDecimalString(parseDecimalToBigInt('50') - 2n * parseDecimalToBigInt(debit)), 'concurrent same-key debited exactly once more');
  const w2Entries = await prisma.escrowLedgerEntry.count({ where: { idempotencyKey: { startsWith: 'pool-fund:mixed-withdrawal:' + results[0].withdrawal.id + ':' } } });
  assert(w2Entries === 1, 'concurrent same-key wrote one debit ledger entry');
  assert((await prisma.auditLog.count({ where: { action: 'WITHDRAWAL_REQUESTED', entityId: results[0].withdrawal.id } })) === 1, 'concurrent same-key wrote one audit row');

  // ---------- 5. replaying the concurrent winner also works ----------
  const replay2: any = await escrow.requestWithdrawal(buyer.id, inputFor(key2));
  assert(replay2.duplicate === true && replay2.withdrawal.id === results[0].withdrawal.id, 'later replay of concurrent key returns winner');
  const acctFinal = await prisma.walletAccount.findUniqueOrThrow({ where: { userId: buyer.id } });
  assert(acctFinal.dailyWithdrawn.toString() === '20', 'daily tally reflects two distinct withdrawals');

  // ---------- helpers: LedgerBalance table == legacy ledger SUM ----------
  const CREDITS = new Set(['DEPOSIT_CREDIT', 'ESCROW_RELEASE', 'ESCROW_REFUND']);
  const ledgerSum = async (account: string): Promise<bigint> => {
    const rows = await prisma.escrowLedgerEntry.findMany({ where: { account, asset: 'TRX', network: 'TRON' } });
    let s = 0n;
    for (const r of rows) {
      const amt = parseDecimalToBigInt(r.amount.toString());
      s += CREDITS.has(String(r.entryType)) ? amt : -amt;
    }
    return s;
  };
  const expectBalance = async (account: string, expected: bigint, label: string) => {
    const row = await prisma.ledgerBalance.findUnique({ where: { account_asset_network: { account, asset: 'TRX', network: 'TRON' } } });
    assert(row !== null, label + ': LedgerBalance row exists');
    assert(parseDecimalToBigInt(row!.balance.toString()) === expected,
      label + ': balance table = ' + bigintToDecimalString(expected) + ' (got ' + row!.balance.toString() + ')');
    assert((await ledgerSum(account)) === expected, label + ': balance table equals the ledger SUM (no drift)');
  };
  // The first (single-part) withdrawal seeded the user's balance row from the
  // legacy ledger: it must equal the true balance, not double-count the debit.
  await expectBalance(buyerBalanceKey(buyer.id), parseDecimalToBigInt('50') - 2n * parseDecimalToBigInt(debit), 'buyer after two withdrawals');
  await expectBalance(poolAccountName('TRON' as any, 'TRX' as any, '10'), parseDecimalToBigInt('20'), 'pool 10-denom account after two credits');

  // ---------- 6. multi-part mixed withdrawal: batched notes/ledger + balance deltas ----------
  const multi = await prisma.user.create({ data: { email: 'wi-multi-' + suf + '@test.local', passwordHash: 'x' } });
  await fundUser(multi.id, '200', 'multi');
  const key3 = 'wi-key-' + suf + '-3';
  const firstMulti: any = await escrow.requestWithdrawal(multi.id, { network: 'TRON', asset: 'TRX', amount: '120', toAddress: TRON_ADDR, idempotencyKey: key3 });
  const wm = firstMulti.withdrawal;
  assert(firstMulti.duplicate === false && wm.mixed === true, 'multi-part withdrawal created mixed');
  // TRX denominations 1000/100/10 → 120 = 100 + 10 + 10 (3 parts).
  assert(Array.isArray(wm.mixingPoolNoteIds) && wm.mixingPoolNoteIds.length === 3, 'three parts minted for 120 TRX');
  const multiNotes = await prisma.poolNote.findMany({ where: { id: { in: wm.mixingPoolNoteIds } } });
  assert(multiNotes.length === 3, 'all three batched notes exist with the returned ids');
  assert(multiNotes.every((n) => n.status === 'SWEEPING'), 'all notes start SWEEPING');
  const denomCounts: Record<string, number> = {};
  for (const n of multiNotes) denomCounts[n.denomination.toString()] = (denomCounts[n.denomination.toString()] ?? 0) + 1;
  assert(denomCounts['100'] === 1 && denomCounts['10'] === 2, 'denominations are 100 + 10 + 10: ' + JSON.stringify(denomCounts));
  const multiLedger = await prisma.escrowLedgerEntry.findMany({ where: { idempotencyKey: { startsWith: 'pool-fund' } , userId: multi.id } });
  const debits = multiLedger.filter((e) => e.idempotencyKey.startsWith('pool-fund:mixed-withdrawal:' + wm.id + ':'));
  const credits = multiLedger.filter((e) => e.idempotencyKey.startsWith('pool-fund-credit:mixed-withdrawal:' + wm.id + ':'));
  assert(debits.length === 3 && credits.length === 3, 'three debit + three credit ledger rows written for the parts');
  for (let i = 0; i < 3; i++) {
    assert(debits.some((e) => e.idempotencyKey === 'pool-fund:mixed-withdrawal:' + wm.id + ':' + i), 'debit key part ' + i);
    assert(credits.some((e) => e.idempotencyKey === 'pool-fund-credit:mixed-withdrawal:' + wm.id + ':' + i), 'credit key part ' + i);
  }
  const part0Debit = debits.find((e) => e.idempotencyKey === 'pool-fund:mixed-withdrawal:' + wm.id + ':0')!;
  assert(parseDecimalToBigInt(part0Debit.amount.toString()) === parseDecimalToBigInt('100') + fee, 'part 0 debit = denomination + fee');
  const wmRow = await prisma.withdrawal.findUniqueOrThrow({ where: { id: wm.id } });
  assert(wmRow.ledgerRef === part0Debit.id, 'withdrawal.ledgerRef points at the first batched ledger row id');
  assert(JSON.stringify(wmRow.mixingPoolNoteIds) === JSON.stringify(wm.mixingPoolNoteIds), 'stored mixingPoolNoteIds match the minted notes');
  const totalDebit3 = parseDecimalToBigInt('120') + 3n * fee;
  const multiExpected = parseDecimalToBigInt('200') - totalDebit3;
  await expectBalance(buyerBalanceKey(multi.id), multiExpected, 'multi-part user after 3-part withdrawal');
  await expectBalance(poolAccountName('TRON' as any, 'TRX' as any, '100'), parseDecimalToBigInt('100'), 'pool 100-denom account (one part)');
  await expectBalance(poolAccountName('TRON' as any, 'TRX' as any, '10'), parseDecimalToBigInt('40'), 'pool 10-denom account (two more parts)');
  const replayMulti: any = await escrow.requestWithdrawal(multi.id, { network: 'TRON', asset: 'TRX', amount: '120', toAddress: TRON_ADDR, idempotencyKey: key3 });
  assert(replayMulti.duplicate === true && replayMulti.withdrawal.id === wm.id, 'multi-part replay returns the original');
  assert((await prisma.escrowLedgerEntry.count({ where: { userId: multi.id, idempotencyKey: { startsWith: 'pool-fund' } } })) === 6, 'multi-part replay wrote no extra ledger rows');
  await expectBalance(buyerBalanceKey(multi.id), multiExpected, 'multi-part user after replay (unchanged)');

  // ---------- 7. cap: > WITHDRAWAL_MAX_MIXED_PARTS parts rejected before any write ----------
  assert(env.WITHDRAWAL_MAX_MIXED_PARTS === 50, 'default mixed-part cap is 50');
  const notesBefore = await prisma.poolNote.count({ where: { userId: buyer.id } });
  const ledgerBefore = await prisma.escrowLedgerEntry.count({ where: { userId: buyer.id } });
  const keyCap = 'wi-key-' + suf + '-cap';
  // 51990 TRX = 51×1000 + 9×100 + 9×10 → 69 parts > 50 (still well within the USD cap).
  await expectValidation(
    () => escrow.requestWithdrawal(buyer.id, { network: 'TRON', asset: 'TRX', amount: '51990', toAddress: TRON_ADDR, idempotencyKey: keyCap }),
    /too many mixed parts \(max 50\)/, 'over-cap mixed withdrawal refused');
  assert((await prisma.withdrawal.count({ where: { idempotencyKey: keyCap } })) === 0, 'cap rejection created no withdrawal row');
  assert((await prisma.poolNote.count({ where: { userId: buyer.id } })) === notesBefore, 'cap rejection minted no notes');
  assert((await prisma.escrowLedgerEntry.count({ where: { userId: buyer.id } })) === ledgerBefore, 'cap rejection wrote no ledger rows');
  await expectBalance(buyerBalanceKey(buyer.id), parseDecimalToBigInt('50') - 2n * parseDecimalToBigInt(debit), 'buyer balance/tally untouched by cap rejection');
  const acctCap = await prisma.walletAccount.findUniqueOrThrow({ where: { userId: buyer.id } });
  assert(acctCap.dailyWithdrawn.toString() === '20', 'cap rejection did not touch the daily tally');

  console.log('ALL WITHDRAWAL-IDEMPOTENCY + MIXED-PART/BALANCE CHECKS PASSED (' + passed + ' assertions)');
}

try {
  await main();
} catch (e: any) {
  console.error('FAILED:', e?.stack || e);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
  // Explicit exit: imported service modules keep handles open that would
  // otherwise leave the container (and its isolated-schema cleanup) hanging.
  process.exit(process.exitCode ?? 0);
}
