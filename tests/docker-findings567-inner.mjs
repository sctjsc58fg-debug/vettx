// Dynamic regression (inside Docker, main-built image) for F-05/F-06/F-07:
//  F-05 broadcastPayout re-sends FAILED (and QUEUED) payouts.
//  F-06 escrow release destination never blocklist-screened; screen is
//       exact-string-match only (Tron hex vs base58, EVM 0x-less bypass).
//  F-07 auto-release trusts buyer proofHash; coverage skipped when the
//       price snapshot is null.
//   node docker-findings567-inner.mjs [vuln|fixed]
// Runs with cwd=/app in the runner image; /data = tron_stubdata volume.
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { totpCodeAt } from '/app/dist/utils/totp.js';

const MODE = process.argv[2] || 'fixed';
const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 400))); if (!c) FAILED = 1; };
const note = (s) => console.log('[findings567] ' + s);
const { poolService } = await import('/app/dist/services/pool.service.js');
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
let stubN567 = 0;
function stubHash567() { stubN567++; return (String(stubN567).padStart(6, '0') + 'abcdef0123456789'.repeat(4)).slice(0, 64); }
function stubSuccess(suf) {
  writeFileSync('/data/createtransaction.json', JSON.stringify({ txID: stubHash567(), raw_data_hex: 'deadbeefcafebabe00112233445566778899aabbccddeeff' }));
  writeFileSync('/data/broadcasttransaction.json', JSON.stringify({ result: true, txid: stubHash567() }));
}
// Tron hex41 -> base58check (for the blocklisted address pair)
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes) {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = bytes.length ? BigInt('0x' + Buffer.from(bytes).toString('hex')) : 0n; let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return B58[0].repeat(zeros) + out;
}
const hex41ToBase58 = (hex41) => {
  const payload = Buffer.from(hex41.toLowerCase(), 'hex');
  const c = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
  return b58(Buffer.concat([payload, c.subarray(0, 4)]));
};
const BLOCKED_TRON_HEX = '41' + '11'.repeat(20);
const BLOCKED_TRON_B58 = hex41ToBase58(BLOCKED_TRON_HEX);
const BLOCKED_EVM = '0x000000000000000000000000000000000000dead';

try {
  await waitHealth();
  const suf = String(Date.now());
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  note('=== register buyer/seller, enroll buyer TOTP ===');
  const registerLogin = async (email) => {
    let rr = await req('POST', '/api/auth/register', { email, password: pw });
    const uid = rr.json?.data?.user?.id;
    // Stack requires email verification -> no token from register. Verify in DB then login.
    if (uid) await prisma.user.update({ where: { id: uid }, data: { emailVerifiedAt: new Date() } });
    if (!rr.json?.data?.accessToken) rr = await req('POST', '/api/auth/login', { email, password: pw });
    return { token: rr.json?.data?.accessToken, id: rr.json?.data?.user?.id, text: rr.text };
  };
  const buyReg = await registerLogin('f567buyer' + suf + '@example.com'); const buyerToken = buyReg.token; const buyerId = buyReg.id;
  const selReg = await registerLogin('f567seller' + suf + '@example.com'); const sellerId = selReg.id; const sellerToken = selReg.token;
  let r = { text: buyReg.text + selReg.text };
  check('users registered', !!buyerToken && !!buyerId && !!sellerToken && !!sellerId, r.text);
  r = await req('POST', '/api/auth/2fa/enroll', { password: pw }, buyerToken);
  const secret = r.json?.data?.secret;
  r = await req('POST', '/api/auth/2fa/confirm', { code: totpCodeAt(secret, Math.floor(Date.now() / 1000)), password: pw }, buyerToken);
  check('buyer totp enrolled', r.status === 200, r.text);
  r = await req('POST', '/api/auth/2fa/enroll', { password: pw }, sellerToken);
  const sellerSecret = r.json?.data?.secret;
  r = await req('POST', '/api/auth/2fa/confirm', { code: totpCodeAt(sellerSecret, Math.floor(Date.now() / 1000)), password: pw }, sellerToken);
  check('seller totp enrolled', r.status === 200, r.text);

  // buyer's clean Tron address (top-up intent)
  r = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'TRON', asset: 'TRX' }, buyerToken);
  const cleanTron = r.json?.data?.depositAddress;
  check('clean tron address issued', /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(cleanTron || ''), r.text);
  note('blocked tron hex=' + BLOCKED_TRON_HEX + ' b58=' + BLOCKED_TRON_B58);

  note('=== F-06a: registerPayoutAddress screening (EVM 0x-less blocklist entry, Tron hex blocklist entry) ===');
  r = await req('POST', '/api/escrow/payout-address', { network: 'SEPOLIA', asset: 'ETH', address: BLOCKED_EVM, totpCode: await freshCode(buyerId, secret) }, buyerToken);
  note('register blocked EVM: ' + r.status + ' ' + r.text);
  if (MODE === 'vuln') check('VULN: blocked EVM payout address registered', r.status === 201, r.text);
  else check('blocked EVM payout address refused', r.status === 400 && /blocklist/i.test(r.text), r.text);
  r = await req('POST', '/api/escrow/payout-address', { network: 'TRON', asset: 'TRX', address: BLOCKED_TRON_B58, totpCode: await freshCode(buyerId, secret) }, buyerToken);
  note('register blocked TRON (b58 candidate, hex blocklist): ' + r.status + ' ' + r.text);
  if (MODE === 'vuln') check('VULN: blocked TRON payout address registered', r.status === 201, r.text);
  else check('blocked TRON payout address refused (canonicalized)', r.status === 400 && /blocklist/i.test(r.text), r.text);
  r = await req('POST', '/api/escrow/payout-address', { network: 'TRON', asset: 'TRX', address: cleanTron, totpCode: await freshCode(buyerId, secret) }, buyerToken);
  check('clean payout address registers', r.status === 201, r.text);

  note('=== F-05: broadcastPayout must refuse FAILED and QUEUED payouts ===');
  stubSuccess(suf);
  for (const [label, status] of [['FAILED', 'FAILED'], ['QUEUED', 'QUEUED']]) {
    const p = await prisma.poolPayout.create({ data: { userId: buyerId, network: 'TRON', asset: 'TRX', denomination: '10', toAddress: cleanTron, status, requestKey: 'f05-' + suf + '-' + status, idempotencyKey: 'f05-' + suf + '-' + status } });
    let threw = null, result = null;
    try { result = await poolService.broadcastPayout(p.id); } catch (e) { threw = e; }
    const after = await prisma.poolPayout.findUnique({ where: { id: p.id } });
    note(label + ' broadcastPayout -> threw=' + (threw?.message || 'no') + ' result=' + JSON.stringify(result) + ' statusAfter=' + after.status + ' txHash=' + after.txHash);
    if (MODE === 'vuln') {
      check('VULN: ' + label + ' payout was (re-)broadcast', after.status === 'CONFIRMED' && !!after.txHash, JSON.stringify(after));
    } else {
      check(label + ' payout refused, still ' + status + ', no txHash', !!threw && after.status === status && !after.txHash, JSON.stringify(after));
    }
  }

  note('=== seed orders for F-06b/F-07 auto-release paths ===');
  const cat = await prisma.category.create({ data: { name: 'F567 ' + suf, slug: 'f567-' + suf } });
  const listing = await prisma.listing.create({ data: { title: 'F567 listing', description: 'dynamic regression fixture', price: '100', currency: 'USD', asset: 'TRX', status: 'ACTIVE', images: [], sellerId, categoryId: cat.id } });
  const past = new Date(Date.now() - 60000);
  const mkOrder = (extra) => prisma.order.create({ data: { listingId: listing.id, buyerId, sellerId, status: 'FIAT_SENT', escrowNetwork: 'TRON', escrowAsset: 'TRX', expectedCryptoAmount: '10', lockedAmount: '10', fiatSentAmount: '1000', autoReleaseAt: past, ...extra } });

  note('=== F-07: null price snapshot + junk proofHash must NOT auto-release ===');
  stubSuccess(suf + 'a');
  const orderA = await mkOrder({ fiatPriceSnapshot: null, fiatProofHash: 'x', buyerPayoutAddress: cleanTron });
  let resA = null, errA = null;
  try { resA = escrow.autoReleaseOrder ? await escrow.autoReleaseOrder(orderA.id) : { skipped: true, reason: 'auto-release removed' }; } catch (e) { errA = e; }
  const afterA = await prisma.order.findUnique({ where: { id: orderA.id } });
  note('orderA: res=' + JSON.stringify(resA) + ' err=' + (errA?.message || 'no') + ' status=' + afterA.status + ' releasedTxHash=' + afterA.releasedTxHash);
  if (MODE === 'vuln') check('VULN: auto-released with null snapshot + junk proof', afterA.status === 'COMPLETED', afterA.status);
  else check('null-snapshot/junk-proof auto-release skipped', afterA.status === 'FIAT_SENT' && !afterA.releasedTxHash, afterA.status);

  note('=== F-06b: blocked release destination must NOT be paid ===');
  stubSuccess(suf + 'b');
  const orderB = await mkOrder({ fiatPriceSnapshot: '100', fiatProofHash: 'abcdef0123456789abcdef0123456789', buyerPayoutAddress: BLOCKED_TRON_B58 });
  if (MODE === 'vuln') {
    let resB = null, errB = null;
    try { resB = escrow.autoReleaseOrder ? await escrow.autoReleaseOrder(orderB.id) : { skipped: true, reason: 'auto-release removed' }; } catch (e) { errB = e; }
    const afterB = await prisma.order.findUnique({ where: { id: orderB.id } });
    note('orderB(vuln auto): res=' + JSON.stringify(resB)?.slice(0, 120) + ' err=' + (errB?.message || 'no') + ' status=' + afterB.status);
    check('VULN: blocked destination was paid via auto-release', afterB.status === 'COMPLETED', afterB.status);
  } else {
    // Release now happens ONLY on seller confirmation; screening must stop
    // a blocked destination there too (seed the prereg row directly, since
    // registration of a blocked address is itself refused post-fix).
    await prisma.payoutAddress.create({ data: { userId: buyerId, network: 'TRON', asset: 'TRX', address: BLOCKED_TRON_B58 } });
    let resB = null, errB = null;
    try { resB = await escrow.confirmFiatReceived(orderB.id, { id: sellerId, role: 'USER' }, { payoutAddress: BLOCKED_TRON_B58, totpCode: await freshCode(sellerId, sellerSecret) }); } catch (e) { errB = e; }
    const afterB = await prisma.order.findUnique({ where: { id: orderB.id } });
    const claimB = await prisma.escrowLedgerEntry.count({ where: { orderId: orderB.id, idempotencyKey: { startsWith: 'release:' } } });
    note('orderB(fixed confirm): err=' + (errB?.message || 'no') + ' status=' + afterB.status + ' claims=' + claimB);
    check('blocked destination refused pre-claim on seller-confirm path', afterB.status === 'FIAT_SENT' && claimB === 0 && !!errB && /blocklist/i.test(errB.message), afterB.status + ' err=' + errB?.message);
  }

  note('=== positive control: timed auto-release NEVER fires; seller confirmation releases ===');
  stubSuccess(suf + 'c');
  const orderC = await mkOrder({ fiatPriceSnapshot: '100', fiatProofHash: '0123456789abcdef0123456789abcdef', buyerPayoutAddress: cleanTron });
  let resC = null, errC = null;
  try { resC = escrow.autoReleaseOrder ? await escrow.autoReleaseOrder(orderC.id) : { skipped: true, reason: 'auto-release removed' }; } catch (e) { errC = e; }
  const afterC1 = await prisma.order.findUnique({ where: { id: orderC.id } });
  note('orderC auto: res=' + JSON.stringify(resC) + ' err=' + (errC?.message || 'no') + ' status=' + afterC1.status);
  if (MODE === 'vuln') {
    check('VULN-era legit auto-release completes', afterC1.status === 'COMPLETED' && !!afterC1.releasedTxHash, afterC1.status);
  } else {
    check('timed auto-release disabled (still FIAT_SENT despite coverage+proof+timer)', afterC1.status === 'FIAT_SENT' && !afterC1.releasedTxHash && !!resC?.skipped, afterC1.status + ' res=' + JSON.stringify(resC));
    // Seller confirms fiat receipt -> the one legitimate release trigger.
    let resD = null, errD = null;
    try { resD = await escrow.confirmFiatReceived(orderC.id, { id: sellerId, role: 'USER' }, { payoutAddress: cleanTron, totpCode: await freshCode(sellerId, sellerSecret) }); } catch (e) { errD = e; }
    const afterC2 = await prisma.order.findUnique({ where: { id: orderC.id } });
    note('orderC seller-confirm: err=' + (errD?.message || 'no') + ' status=' + afterC2.status + ' releasedTxHash=' + afterC2.releasedTxHash);
    check('seller confirmation releases escrow', afterC2.status === 'COMPLETED' && !!afterC2.releasedTxHash, afterC2.status + ' err=' + errD?.message);

    note('=== markFiatSent never arms a timer (even with coverage + proof) ===');
    const orderF = await prisma.order.create({ data: { listingId: listing.id, buyerId, sellerId, status: 'CRYPTO_LOCKED', escrowNetwork: 'TRON', escrowAsset: 'TRX', expectedCryptoAmount: '10', lockedAmount: '10', fiatPriceSnapshot: '100', buyerPayoutAddress: cleanTron } });
    r = await req('POST', '/api/escrow/orders/' + orderF.id + '/fiat-sent', { amount: 1000, proofHash: 'abcdef0123456789abcdef0123456789' }, buyerToken);
    note('fiat-sent: ' + r.status + ' ' + r.text.slice(0, 300));
    check('fiat-sent accepted', r.status === 200, r.text);
    check('autoReleaseAt stays null (no timer armed)', r.json?.data?.autoReleaseAt === null, r.text);
  }
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary (MODE=' + MODE + ') ===');
console.log(FAILED === 0 ? 'ALL FINDINGS567 CHECKS PASSED' : 'SOME FINDINGS567 CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
