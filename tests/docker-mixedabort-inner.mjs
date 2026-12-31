// Docker-only regression #1: mixed-withdrawal abort must never double-spend
// a note against a concurrent /pool/withdraw.
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e='') => { console.log((c?'PASS: ':'FAIL: ')+n+(c?'':' :: '+String(e).slice(0,300))); if(!c) FAILED=1; };
try {
  const suf = String(Date.now());
  const u = await prisma.user.create({ data: { email: 'race'+suf+'@example.com', passwordHash: 'x', displayName: 'Race' } });
  await prisma.walletAccount.upsert({ where: { userId: u.id }, update: {}, create: { userId: u.id } });
  const note = await prisma.poolNote.create({ data: { userId: u.id, network: 'TRON', asset: 'TRX', denomination: '10', status: 'UNSPENT', commitmentHash: 'race-'+suf, auditEnc: 'x' } });
  // Simulate the old race window: note claimed to SPENT by a concurrent
  // /pool/withdraw, then the abort runs. The conditional claim must miss
  // and book NO refund.
  const w = await prisma.withdrawal.create({ data: { userId: u.id, walletAccountId: (await prisma.walletAccount.findUniqueOrThrow({where:{userId:u.id}})).id, network: 'TRON', asset: 'TRX', amount: '10', toAddress: 'TTestAddressAAAAAAAAAAAAAAAAAA', mixed: true, mixingPoolNoteIds: [note.id], status: 'PENDING', idempotencyKey: 'w1-'+suf } });
  await prisma.poolNote.updateMany({ where: { id: note.id, status: 'UNSPENT' }, data: { status: 'SPENT', spentAt: new Date() } });
  const { PoolService } = await import('/app/dist/services/pool.service.js');
  const pool = new PoolService();
  await pool.reverseMixedWithdrawalDebit(w.id, 'race test abort');
  const after = await prisma.poolNote.findUniqueOrThrow({ where: { id: note.id } });
  const refund = await prisma.escrowLedgerEntry.findFirst({ where: { idempotencyKey: 'pool-fund-reversal:' + note.id } });
  check('note stays SPENT (abort did not overwrite)', after.status === 'SPENT', after.status);
  check('no refund booked against spent note', refund === null, refund?.id ?? '');
  check('parent FAILED without double-crediting', (await prisma.withdrawal.findUniqueOrThrow({where:{id:w.id}})).status === 'FAILED');
  // And the open-withdrawal lock: a fresh UNSPENT note owned by the same
  // mixed withdrawal must be refused by /pool/withdraw's reservation rule.
  const note2 = await prisma.poolNote.create({ data: { userId: u.id, network: 'TRON', asset: 'TRX', denomination: '10', status: 'UNSPENT', commitmentHash: 'race2-'+suf, auditEnc: 'x' } });
  const w2 = await prisma.withdrawal.create({ data: { userId: u.id, walletAccountId: (await prisma.walletAccount.findUniqueOrThrow({where:{userId:u.id}})).id, network: 'TRON', asset: 'TRX', amount: '10', toAddress: 'TTestAddressAAAAAAAAAAAAAAAAAA', mixed: true, mixingPoolNoteIds: [note2.id], status: 'PENDING', idempotencyKey: 'w2-'+suf } });
  let refused = false;
  try { await pool.withdraw(u.id, { network: 'TRON', asset: 'TRX', denomination: '10', noteIds: [note2.id], toAddress: 'TN17Pd3duEyfdiys6vQ2FnA1gMfZbaiaVV', idempotencyKey: 'race-'+suf, totpCode: undefined }); } catch (e) { console.log('pool.withdraw error:', String(e?.message ?? e)); refused = /reserved|already|not spendable/i.test(String(e?.message ?? e)); }
  const note2After = await prisma.poolNote.findUniqueOrThrow({ where: { id: note2.id } });
  check('reserved note refused by /pool/withdraw (not spent)', refused && note2After.status === 'UNSPENT', note2After.status);
} catch (e) { console.log('FATAL', e?.stack||e); FAILED=1; } finally { await prisma.$disconnect().catch(()=>undefined); }
console.log(FAILED===0 ? 'ALL MIXED-ABORT RACE CHECKS PASSED' : 'SOME MIXED-ABORT RACE CHECKS FAILED');
process.exit(FAILED?1:0);
