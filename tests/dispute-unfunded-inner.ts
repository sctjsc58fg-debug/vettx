/**
 * Behavioral checks for disputes opened BEFORE funds are locked.
 *
 * Pre-fix bug: openDispute allowed AWAITING_DEPOSIT orders, but BOTH staff
 * outcomes threw "no locked escrow amount", and cancelOrder refuses DISPUTED
 * orders -> such a dispute and its unfunded order were wedged forever.
 *
 * Run against an ISOLATED Postgres schema:
 *   docker compose --profile dev run --rm --no-deps -T dev sh tests/run-dispute-unfunded.sh
 */
import prisma from '../src/utils/prisma.js';
import { EscrowService } from '../src/services/escrow.service.js';
import { encryptTotpSecret, totpCodeAt, generateTotpSecretBase32 } from '../src/utils/totp.js';

const escrow = new EscrowService();
let passed = 0;
function assert(cond: any, msg: string) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); passed++; }
async function expectError(fn: () => Promise<any>, pattern: RegExp, label: string) {
  try { await fn(); } catch (e: any) {
    assert(pattern.test(String(e?.message || e)), label + ': unexpected error message: ' + String(e?.message || e));
    return;
  }
  throw new Error('ASSERT FAILED: ' + label + ': expected rejection but succeeded');
}

const suf = String(Date.now());
const TRON_ADDR = 'TN17Pd3duEyfdiys6vQ2FnA1gMfZbaiaVV';
const stepNow = () => Math.floor(Date.now() / 1000 / 30);
async function freshCode(userId: string, secret: string) {
  await prisma.user.update({ where: { id: userId }, data: { totpLastStep: BigInt(stepNow() - 1) } });
  return totpCodeAt(secret, Math.floor(Date.now() / 1000));
}

async function main() {
  const staffSecret = generateTotpSecretBase32();
  const [buyer, seller, staff, adminNoTotp] = await Promise.all([
    prisma.user.create({ data: { email: 'du-buyer-' + suf + '@test.local', passwordHash: 'x' } }),
    prisma.user.create({ data: { email: 'du-seller-' + suf + '@test.local', passwordHash: 'x' } }),
    prisma.user.create({ data: { email: 'du-staff-' + suf + '@test.local', passwordHash: 'x', role: 'MODERATOR', totpEnabledAt: new Date(), totpSecretEnc: encryptTotpSecret(staffSecret), totpLastStep: BigInt(stepNow() - 60) } }),
    prisma.user.create({ data: { email: 'du-admin-' + suf + '@test.local', passwordHash: 'x', role: 'ADMIN' } }),
  ]);
  const buyerActor = { id: buyer.id, role: 'USER' as any };
  const staffActor = { id: staff.id, role: 'MODERATOR' as any };
  const adminActor = { id: adminNoTotp.id, role: 'ADMIN' as any };
  const cat = await prisma.category.create({ data: { name: 'DisputeUnfunded ' + suf, slug: 'du-' + suf } });
  const listing = await prisma.listing.create({ data: { title: 'DU listing', description: 'fixture', price: '100', currency: 'USD', asset: 'TRX', status: 'ACTIVE', images: [], sellerId: seller.id, categoryId: cat.id } });
  const mkOrder = (extra: any) => prisma.order.create({ data: { listingId: listing.id, buyerId: buyer.id, sellerId: seller.id, escrowNetwork: 'TRON', escrowAsset: 'TRX', expectedCryptoAmount: '10', buyerPayoutAddress: TRON_ADDR, ...extra } });
  const mkLockFixture = (orderId: string, key: string) => prisma.escrowLedgerEntry.create({ data: { orderId, userId: seller.id, entryType: 'ESCROW_LOCK', account: 'user:' + seller.id + ':available', counterAccount: 'escrow:' + orderId, amount: '10', asset: 'TRX', network: 'TRON', txRef: 'fixture', idempotencyKey: key } });

  // ---------- 1. unfunded (AWAITING_DEPOSIT) dispute: RELEASE refused, REFUND closes + cancels ----------
  const orderA = await mkOrder({ status: 'AWAITING_DEPOSIT' });
  const intentA = await prisma.depositIntent.create({ data: { orderId: orderA.id, userId: seller.id, network: 'TRON', asset: 'TRX', expectedAmount: '10', status: 'PENDING', expiresAt: new Date(Date.now() + 3600_000) } });
  const dispA = await escrow.openDispute(orderA.id, buyerActor, { reason: 'seller never funded the escrow address' });
  let ordA = await prisma.order.findUniqueOrThrow({ where: { id: orderA.id } });
  assert(ordA.status === 'DISPUTED', 'dispute opened before any deposit moves the order to DISPUTED');
  assert(ordA.lockedAmount === null, 'unfunded order has no lockedAmount');

  await expectError(
    () => escrow.resolveDispute(dispA.id, staffActor, { status: 'RESOLVED', resolution: 'release', outcome: 'RELEASE_TO_BUYER' }),
    /REFUND_TO_SELLER/, 'unfunded RELEASE_TO_BUYER refused with a pointer to REFUND_TO_SELLER');
  assert((await prisma.dispute.findUniqueOrThrow({ where: { id: dispA.id } })).status === 'OPEN', 'refused release leaves dispute OPEN');
  assert((await prisma.order.findUniqueOrThrow({ where: { id: orderA.id } })).status === 'DISPUTED', 'refused release leaves order DISPUTED');

  const codeA = await freshCode(staff.id, staffSecret);
  const closedA = await escrow.resolveDispute(dispA.id, staffActor, { status: 'RESOLVED', resolution: 'no deposit was ever made; cancel the order', outcome: 'REFUND_TO_SELLER', totpCode: codeA });
  assert(closedA.status === 'RESOLVED', 'unfunded dispute closed as RESOLVED');
  assert(closedA.resolvedById === staff.id && !!closedA.resolvedAt, 'dispute records resolver and timestamp');
  ordA = await prisma.order.findUniqueOrThrow({ where: { id: orderA.id } });
  assert(ordA.status === 'CANCELLED', 'unfunded order is CANCELLED (was wedged in DISPUTED)');
  assert(ordA.lockedAmount === null && ordA.lockedTxHash === null, 'cancelled unfunded order has no locked fields');
  assert((await prisma.escrowLedgerEntry.count({ where: { orderId: orderA.id } })) === 0, 'no ledger entries: nothing was locked, so nothing is refunded');
  assert((await prisma.depositIntent.findUniqueOrThrow({ where: { id: intentA.id } })).status === 'EXPIRED', 'pending deposit intent expired with the cancelled order');
  assert(!!(await prisma.auditLog.findFirst({ where: { orderId: orderA.id, action: 'DISPUTE_CLOSED_UNFUNDED' } })), 'audit log records DISPUTE_CLOSED_UNFUNDED');
  await expectError(
    () => escrow.resolveDispute(dispA.id, staffActor, { status: 'RESOLVED', resolution: 'again', outcome: 'REFUND_TO_SELLER' }),
    /already closed/, 'second resolve refused');

  // ---------- 2. unfunded dispute in AWAITING_PAYMENT_DETAILS closes the same way ----------
  const orderE = await mkOrder({ status: 'AWAITING_PAYMENT_DETAILS' });
  const dispE = await escrow.openDispute(orderE.id, buyerActor, { reason: 'terms were never agreed' });
  await escrow.resolveDispute(dispE.id, staffActor, { status: 'REJECTED', resolution: 'order never reached escrow', outcome: 'REFUND_TO_SELLER', totpCode: await freshCode(staff.id, staffSecret) });
  assert((await prisma.order.findUniqueOrThrow({ where: { id: orderE.id } })).status === 'CANCELLED', 'pre-escrow dispute cancels the order too');
  assert((await prisma.dispute.findUniqueOrThrow({ where: { id: dispE.id } })).status === 'REJECTED', 'input.status (REJECTED) is preserved on the closed dispute');
  assert((await prisma.escrowLedgerEntry.count({ where: { orderId: orderE.id } })) === 0, 'pre-escrow cancel moves no ledger entries');

  // ---------- 3. staff TOTP stays mandatory on the unfunded close ----------
  const orderD = await mkOrder({ status: 'AWAITING_DEPOSIT' });
  const dispD = await escrow.openDispute(orderD.id, buyerActor, { reason: 'unfunded, no totp staff' });
  await expectError(
    () => escrow.resolveDispute(dispD.id, adminActor, { status: 'RESOLVED', resolution: 'cancel', outcome: 'REFUND_TO_SELLER' }),
    /TOTP|Authenticator/, 'staff without enrolled TOTP cannot close an unfunded dispute');
  assert((await prisma.dispute.findUniqueOrThrow({ where: { id: dispD.id } })).status === 'OPEN', 'no-TOTP refusal leaves dispute OPEN');
  assert((await prisma.order.findUniqueOrThrow({ where: { id: orderD.id } })).status === 'DISPUTED', 'no-TOTP refusal leaves order DISPUTED');
  assert((await prisma.escrowLedgerEntry.count({ where: { orderId: orderD.id } })) === 0, 'no-TOTP refusal moves nothing');

  // ---------- 4. funded refund still refunds the locked amount (regression) ----------
  const orderB = await mkOrder({ status: 'CRYPTO_LOCKED', lockedAmount: '10', lockedTxHash: 'fixture-lock-tx' });
  await mkLockFixture(orderB.id, 'du-lock-' + suf);
  const dispB = await escrow.openDispute(orderB.id, buyerActor, { reason: 'fiat not received' });
  await escrow.resolveDispute(dispB.id, staffActor, { status: 'REJECTED', resolution: 'seller wins; refund', outcome: 'REFUND_TO_SELLER', totpCode: await freshCode(staff.id, staffSecret) });
  const ordB = await prisma.order.findUniqueOrThrow({ where: { id: orderB.id } });
  assert(ordB.status === 'CANCELLED', 'funded dispute refund cancels the order');
  const refundB = await prisma.escrowLedgerEntry.findFirst({ where: { orderId: orderB.id, entryType: 'ESCROW_REFUND' } });
  assert(refundB?.amount?.toString() === '10', 'funded dispute refund credits the locked amount to the seller');
  assert(refundB?.account === 'user:' + seller.id + ':available', 'refund goes to seller available balance');
  assert((await prisma.dispute.findUniqueOrThrow({ where: { id: dispB.id } })).status === 'REJECTED', 'funded refund records input.status');

  // ---------- 5. fail closed on inconsistent books: ESCROW_LOCK entry without lockedAmount ----------
  const orderC = await mkOrder({ status: 'AWAITING_DEPOSIT' });
  const dispC = await escrow.openDispute(orderC.id, buyerActor, { reason: 'inconsistent ledger fixture' });
  await mkLockFixture(orderC.id, 'du-stray-lock-' + suf);
  const codeC = await freshCode(staff.id, staffSecret);
  const stepBeforeC = (await prisma.user.findUniqueOrThrow({ where: { id: staff.id } })).totpLastStep;
  await expectError(
    () => escrow.resolveDispute(dispC.id, staffActor, { status: 'RESOLVED', resolution: 'try close', outcome: 'REFUND_TO_SELLER', totpCode: codeC }),
    /ESCROW_LOCK/, 'stray ESCROW_LOCK fails closed instead of cancelling');
  assert((await prisma.dispute.findUniqueOrThrow({ where: { id: dispC.id } })).status === 'OPEN', 'stray lock: dispute stays OPEN');
  assert((await prisma.order.findUniqueOrThrow({ where: { id: orderC.id } })).status === 'DISPUTED', 'stray lock: order stays DISPUTED');
  assert((await prisma.user.findUniqueOrThrow({ where: { id: staff.id } })).totpLastStep === stepBeforeC, 'stray lock: failed tx rolls back TOTP consumption');
  assert((await prisma.escrowLedgerEntry.count({ where: { orderId: orderC.id, entryType: 'ESCROW_REFUND' } })) === 0, 'stray lock: no refund entry created');

  console.log('ALL DISPUTE-UNFUNDED CHECKS PASSED (' + passed + ' assertions)');
}

try {
  await main();
} catch (e: any) {
  console.error('FAILED:', e?.stack || e);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
