// Dynamic checks (inside Docker, main-built image) for the three policies:
//  1) Proof is only asked once a dispute is opened (seller disputes fiat
//     receipt): buyer submits proof during the dispute; staff cannot
//     RELEASE_TO_BUYER without proof on record. Normal seller-confirm
//     releases need no proof.
//  2) Buyer cancel (before FIAT_SENT) returns the FULL locked amount to the
//     seller with no platform fee.
//  3) Successful order: platform fee tiered 1%-2% by fiat value
//     (<$100 -> 2%, $100-$1000 -> 1.5%, >=$1000 -> 1%).
//   node docker-policyt3-inner.mjs
// Runs with cwd=/app in the runner image; /data = tron_stubdata volume.
import { writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { totpCodeAt } from '/app/dist/utils/totp.js';

const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 400))); if (!c) FAILED = 1; };
const note = (s) => console.log('[policy3] ' + s);
const { EscrowService } = await import('/app/dist/services/escrow.service.js');
const escrow = new EscrowService();

async function req(m, p, b, t) {
  const h = { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
  const r = await fetch(BASE + p, { method: m, headers: h, body: b !== undefined ? JSON.stringify(b) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}
async function waitHealth() {
  for (let i = 0; i < 24; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) return; } catch {} await new Promise((s) => setTimeout(s, 5000)); }
  throw new Error('api never healthy');
}
const nowStep = () => Math.floor(Date.now() / 1000 / 30);
async function freshCode(userId, secret) {
  const step = nowStep();
  await prisma.user.update({ where: { id: userId }, data: { totpLastStep: BigInt(step - 1) } });
  return totpCodeAt(secret, Math.floor(Date.now() / 1000));
}
let stubNp3 = 0;
function stubHashP3() { stubNp3++; return (String(stubNp3).padStart(6, '0') + 'abcdef0123456789'.repeat(4)).slice(0, 64); }
function stubSuccess(suf) {
  writeFileSync('/data/createtransaction.json', JSON.stringify({ txID: stubHashP3(), raw_data_hex: 'deadbeefcafebabe00112233445566778899aabbccddeeff' }));
  writeFileSync('/data/broadcasttransaction.json', JSON.stringify({ result: true, txid: stubHashP3() }));
}
const ATTACKER_HEX = '41' + 'aa'.repeat(20);
const balanceOf = async (t, network = 'TRON', asset = 'TRX') => (await req('GET', `/api/escrow/wallet/balance?network=${network}&asset=${asset}`, undefined, t)).json?.data?.balance;
async function enroll(userId, token, password) {
  let r = await req('POST', '/api/auth/2fa/enroll', { password }, token);
  const secret = r.json?.data?.secret;
  r = await req('POST', '/api/auth/2fa/confirm', { code: totpCodeAt(secret, Math.floor(Date.now() / 1000)), password }, token);
  if (r.status !== 200) throw new Error('totp enroll failed: ' + r.text);
  return secret;
}

try {
  await waitHealth();
  const suf = String(Date.now());
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  note('=== register buyer/seller/staff, enroll TOTP ===');
  const regLogin = async (email) => {
    let rr = await req('POST', '/api/auth/register', { email, password: pw });
    const uid = rr.json?.data?.user?.id;
    if (uid) await prisma.user.update({ where: { id: uid }, data: { emailVerifiedAt: new Date() } });
    if (!rr.json?.data?.accessToken) rr = await req('POST', '/api/auth/login', { email, password: pw });
    return { token: rr.json?.data?.accessToken, id: rr.json?.data?.user?.id, text: rr.text };
  };
  const bReg = await regLogin('pol3buyer' + suf + '@example.com'); const buyerToken = bReg.token; const buyerId = bReg.id;
  const sReg = await regLogin('pol3seller' + suf + '@example.com'); const sellerToken = sReg.token; const sellerId = sReg.id;
  const tReg = await regLogin('pol3staff' + suf + '@example.com'); const staffToken = tReg.token; const staffId = tReg.id;
  let r;
  await prisma.user.update({ where: { id: staffId }, data: { role: 'MODERATOR' } });
  check('users registered', !!buyerToken && !!sellerToken && !!staffToken, bReg.text + sReg.text + tReg.text);
  const buyerSecret = await enroll(buyerId, buyerToken, pw);
  const sellerSecret = await enroll(sellerId, sellerToken, pw);
  check('totp enrolled (buyer+seller)', !!buyerSecret && !!sellerSecret);

  // buyer clean Tron address + preregistered payout address (real API)
  r = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'TRON', asset: 'TRX' }, buyerToken);
  const cleanTron = r.json?.data?.depositAddress;
  r = await req('POST', '/api/escrow/payout-address', { network: 'TRON', asset: 'TRX', address: cleanTron, totpCode: await freshCode(buyerId, buyerSecret) }, buyerToken);
  check('clean payout address preregistered', r.status === 201, r.text);

  // seller balance 20 TRX via honest top-up claim (stub RPC)
  r = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'TRON', asset: 'TRX' }, sellerToken);
  const sellerAddr = r.json?.data?.depositAddress; const sellerIntent = r.json?.data?.intentId;
  const nowHex = Date.now().toString(16); const sig = ('e'.repeat(64 - nowHex.length) + nowHex).slice(0, 64);
  writeFileSync('/data/tx_' + sig + '.json', JSON.stringify({ result: { txID: sig, raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: ATTACKER_HEX, to_address: sellerAddr, amount: 20000000 } } }], blockNumber: 100 } } }));
  writeFileSync('/data/info_' + sig + '.json', JSON.stringify({ result: { id: sig, blockNumber: 100, contractRet: 'SUCCESS' } }));
  r = await req('POST', '/api/escrow/wallet/claim-deposit', { txHash: sig, network: 'TRON', asset: 'TRX', intentId: sellerIntent }, sellerToken);
  check('seller topup credited', r.status === 200 && (await balanceOf(sellerToken)) === '20', r.text);

  const cat = await prisma.category.create({ data: { name: 'Pol3 ' + suf, slug: 'pol3-' + suf } });
  const listing = await prisma.listing.create({ data: { title: 'Policy3 listing', description: 'dynamic fixture', price: '100', currency: 'USD', asset: 'TRX', status: 'ACTIVE', images: [], sellerId, categoryId: cat.id } });
  const mkOrder = (extra) => prisma.order.create({ data: { listingId: listing.id, buyerId, sellerId, escrowNetwork: 'TRON', escrowAsset: 'TRX', expectedCryptoAmount: '10', lockedAmount: '10', buyerPayoutAddress: cleanTron, ...extra } });
  const feeOf = async (orderId) => (await prisma.escrowLedgerEntry.findFirst({ where: { orderId, entryType: 'FEE' }, orderBy: { createdAt: 'asc' } }))?.amount?.toString();

  note('=== fee tiers via seller-confirm releases (no proof needed in normal flow) ===');
  const tiers = [
    ['5', '0.2', 'fiat $50 -> 2%'],
    ['50', '0.15', 'fiat $500 -> 1.5%'],
    ['100', '0.1', 'fiat $1000 -> 1%'],
  ];
  for (let i = 0; i < tiers.length; i++) {
    const [snapshot, expectFee, label] = tiers[i];
    stubSuccess(suf + 'fee' + i);
    const o = await mkOrder({ status: 'FIAT_SENT', fiatPriceSnapshot: snapshot, fiatSentAmount: '1000', fiatProofHash: null });
    const res = await escrow.confirmFiatReceived(o.id, { id: sellerId, role: 'USER' }, { payoutAddress: cleanTron, totpCode: await freshCode(sellerId, sellerSecret) });
    const after = await prisma.order.findUnique({ where: { id: o.id } });
    const fee = await feeOf(o.id);
    note(label + ': status=' + after.status + ' fee=' + fee + ' expected=' + expectFee);
    check('tier ' + label + ' fee=' + expectFee, after.status === 'COMPLETED' && fee === expectFee, after.status + ' fee=' + fee);
  }

  note('=== buyer cancel before FIAT_SENT returns FULL locked amount, no fee ===');
  const balBefore = await balanceOf(sellerToken);
  const oc = await mkOrder({ status: 'CRYPTO_LOCKED', fiatPriceSnapshot: '100' });
  // realistic lock pair (net zero on seller available)
  await prisma.escrowLedgerEntry.create({ data: { orderId: oc.id, userId: sellerId, entryType: 'DEPOSIT_CREDIT', account: 'user:' + sellerId + ':available', counterAccount: 'deposit:fixture' + suf, amount: '10', asset: 'TRX', network: 'TRON', txRef: 'fixture', idempotencyKey: 'pol3-lock-credit-' + suf } });
  await prisma.escrowLedgerEntry.create({ data: { orderId: oc.id, userId: sellerId, entryType: 'ESCROW_LOCK', account: 'user:' + sellerId + ':available', counterAccount: 'escrow:' + oc.id, amount: '10', asset: 'TRX', network: 'TRON', txRef: 'fixture', idempotencyKey: 'pol3-lock-debit-' + suf } });
  check('balance unchanged by lock pair', (await balanceOf(sellerToken)) === balBefore, await balanceOf(sellerToken));
  await escrow.cancelOrder(oc.id, { id: buyerId, role: 'USER' });
  const afterC = await prisma.order.findUnique({ where: { id: oc.id } });
  const refund = await prisma.escrowLedgerEntry.findFirst({ where: { orderId: oc.id, idempotencyKey: 'cancel-refund:' + oc.id } });
  const balAfter = await balanceOf(sellerToken);
  note('cancel: status=' + afterC.status + ' refund=' + refund?.amount?.toString() + ' bal ' + balBefore + '->' + balAfter + ' feeEntries=' + await prisma.escrowLedgerEntry.count({ where: { orderId: oc.id, entryType: 'FEE' } }));
  check('cancelled order', afterC.status === 'CANCELLED', afterC.status);
  check('full amount returned (10, balance +10)', refund?.amount?.toString() === '10' && balAfter === String(Number(balBefore) + 10), 'bal=' + balAfter);
  check('no platform fee on cancel', (await prisma.escrowLedgerEntry.count({ where: { orderId: oc.id, entryType: 'FEE' } })) === 0);

  note('=== cancel after FIAT_SENT refused (dispute path instead) ===');
  const oc2 = await mkOrder({ status: 'FIAT_SENT', fiatPriceSnapshot: '100' });
  let cancelErr = null;
  try { await escrow.cancelOrder(oc2.id, { id: buyerId, role: 'USER' }); } catch (e) { cancelErr = e; }
  check('FIAT_SENT cancel refused', !!cancelErr && /FIAT_SENT/.test(cancelErr.message), cancelErr?.message);

  note('=== proof only on seller dispute: gate, buyer submission, then staff release ===');
  stubSuccess(suf + 'd');
  const od = await mkOrder({ status: 'FIAT_SENT', fiatPriceSnapshot: '100', fiatSentAmount: '1000', fiatProofHash: null });
  // realistic lock pair: dispute release requires lockedAmount + a matching ESCROW_LOCK entry
  await prisma.escrowLedgerEntry.create({ data: { orderId: od.id, userId: sellerId, entryType: 'DEPOSIT_CREDIT', account: 'user:' + sellerId + ':available', counterAccount: 'deposit:fixture-d' + suf, amount: '10', asset: 'TRX', network: 'TRON', txRef: 'fixture-d', idempotencyKey: 'pol3-dlock-credit-' + suf } });
  await prisma.escrowLedgerEntry.create({ data: { orderId: od.id, userId: sellerId, entryType: 'ESCROW_LOCK', account: 'user:' + sellerId + ':available', counterAccount: 'escrow:' + od.id, amount: '10', asset: 'TRX', network: 'TRON', txRef: 'fixture-d', idempotencyKey: 'pol3-dlock-debit-' + suf } });
  r = await req('POST', '/api/escrow/orders/' + od.id + '/disputes', { reason: 'fiat not received' }, sellerToken);
  check('seller opened dispute', r.status === 201, r.text);
  const disputeId = r.json?.data?.id;
  r = await req('POST', '/api/escrow/disputes/' + disputeId + '/resolve', { status: 'RESOLVED', resolution: 'buyer paid', outcome: 'RELEASE_TO_BUYER' }, staffToken);
  note('resolve without proof: ' + r.status + ' ' + r.text);
  check('dispute release without proof refused', r.status === 400 && /proof/i.test(r.text), r.text);
  let odNow = await prisma.order.findUnique({ where: { id: od.id } });
  check('order still DISPUTED', odNow.status === 'DISPUTED', odNow.status);
  r = await req('POST', '/api/escrow/orders/' + od.id + '/dispute-proof', { proofHash: 'abcdef0123456789abcdef0123456789' }, sellerToken);
  check('seller cannot submit buyer proof (403)', r.status === 403, r.text);
  r = await req('POST', '/api/escrow/orders/' + od.id + '/dispute-proof', { proofHash: 'abcdef0123456789abcdef0123456789' }, buyerToken);
  check('buyer proof submitted', r.status === 200, r.text);
  odNow = await prisma.order.findUnique({ where: { id: od.id } });
  check('proof on record', odNow.fiatProofHash === 'abcdef0123456789abcdef0123456789', odNow.fiatProofHash);
  r = await req('POST', '/api/escrow/disputes/' + disputeId + '/resolve', { status: 'RESOLVED', resolution: 'buyer proof verified', outcome: 'RELEASE_TO_BUYER' }, staffToken);
  check('staff release after proof', r.status === 200, r.text);
  odNow = await prisma.order.findUnique({ where: { id: od.id } });
  const feeD = await feeOf(od.id);
  note('dispute release: status=' + odNow.status + ' fee=' + feeD + ' tx=' + odNow.releasedTxHash);
  check('dispute release completes with tiered fee 0.1 (fiat $1000 -> 1%)', odNow.status === 'COMPLETED' && feeD === '0.1', odNow.status + ' fee=' + feeD);
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary ===');
console.log(FAILED === 0 ? 'ALL POLICY3 CHECKS PASSED' : 'SOME POLICY3 CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
