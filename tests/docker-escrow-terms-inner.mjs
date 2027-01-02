// Docker-only regression: seller-proposed escrow terms must be listing-bound
// and buyer-accepted before any funds can lock.
// Run: docker compose exec -T api node /tmp/escrow-terms-inner.mjs  (cwd=/app, image built from Dockerfile)
import { writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { totpCodeAt } from '/app/dist/utils/totp.js';
const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 400))); if (!c) FAILED = 1; };
const note = (s) => console.log('[escrow-terms] ' + s);
async function req(m, p, b, t) {
  const h = { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
  const r = await fetch(BASE + p, { method: m, headers: h, body: b !== undefined ? JSON.stringify(b) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}
async function waitHealth() {
  for (let i = 0; i < 36; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) return; } catch {} await new Promise((s) => setTimeout(s, 5000)); }
  throw new Error('api never healthy');
}
const nowStep = () => Math.floor(Date.now() / 1000 / 30);
async function freshCode(userId, secret) {
  const step = nowStep();
  await prisma.user.update({ where: { id: userId }, data: { totpLastStep: BigInt(step - 1) } });
  return totpCodeAt(secret, Math.floor(Date.now() / 1000));
}
async function enroll(userId, token, password) {
  let r = await req('POST', '/api/auth/2fa/enroll', { password }, token);
  const secret = r.json?.data?.secret;
  r = await req('POST', '/api/auth/2fa/confirm', { code: totpCodeAt(secret, Math.floor(Date.now() / 1000)), password }, token);
  if (r.status !== 200) throw new Error('totp enroll failed: ' + r.text);
  return secret;
}
const ATTACKER_HEX = '41' + 'aa'.repeat(20);
try {
  await waitHealth();
  const suf = String(Date.now());
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  let r = await req('POST', '/api/auth/register', { email: 'etbuyer' + suf + '@example.com', password: pw });
  const buyerToken = r.json?.data?.accessToken; const buyerId = r.json?.data?.user?.id;
  r = await req('POST', '/api/auth/register', { email: 'etseller' + suf + '@example.com', password: pw });
  const sellerToken = r.json?.data?.accessToken; const sellerId = r.json?.data?.user?.id;
  check('users registered', !!buyerId && !!sellerId, r.text);
  // Email verification required in this stack: mark verified directly (DB
  // fixture, same as other docker inners) then log in for real tokens.
  await prisma.user.updateMany({ where: { id: { in: [buyerId, sellerId] } }, data: { emailVerifiedAt: new Date() } });
  r = await req('POST', '/api/auth/login', { email: 'etbuyer' + suf + '@example.com', password: pw });
  const buyerToken2 = r.json?.data?.accessToken;
  r = await req('POST', '/api/auth/login', { email: 'etseller' + suf + '@example.com', password: pw });
  const sellerToken2 = r.json?.data?.accessToken;
  check('login tokens after verification', !!buyerToken2 && !!sellerToken2, r.text);
  const buyerSecret = await enroll(buyerId, buyerToken2, pw);
  // Buyer preregistered payout (clean Tron addr from a top-up intent)
  r = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'TRON', asset: 'TRX' }, buyerToken2);
  const cleanTron = r.json?.data?.depositAddress;
  r = await req('POST', '/api/escrow/payout-address', { network: 'TRON', asset: 'TRX', address: cleanTron, totpCode: await freshCode(buyerId, buyerSecret) }, buyerToken2);
  check('buyer payout preregistered', r.status === 201, r.text);
  // Seller preloaded balance 100 TRX (ledger fixture; the stub-RPC top-up
  // claim path is covered by other inners and unrelated to this fix).
  await prisma.walletAccount.upsert({ where: { userId: sellerId }, update: {}, create: { userId: sellerId } });
  await prisma.escrowLedgerEntry.create({ data: { userId: sellerId, entryType: 'DEPOSIT_CREDIT', account: 'user:' + sellerId + ':available', counterAccount: 'deposit:fixture-' + suf, amount: '100', asset: 'TRX', network: 'TRON', txRef: 'fixture', idempotencyKey: 'et-preload-' + suf } });
  r = await req('GET', '/api/escrow/wallet/balance?network=TRON&asset=TRX', undefined, sellerToken2);
  check('seller preloaded balance 100', r.json?.data?.balance === '100', r.text);

  const cat = await prisma.category.create({ data: { name: 'EscrowTerms ' + suf, slug: 'et-' + suf } });
  // Listing: sells TRX, price 100 USD/unit, band 1..50
  r = await req('POST', '/api/listings', { title: 'Escrow terms listing', description: 'Listing bound escrow terms regression fixture.', price: 100, currency: 'USD', asset: 'TRX', minAmount: 1, maxAmount: 50, categoryId: cat.id, status: 'ACTIVE' }, sellerToken2);
  const listingId = r.json?.data?.id;
  check('listing created', !!listingId, r.text);
  r = await req('POST', '/api/orders', { listingId }, buyerToken2);
  const orderId = r.json?.data?.id;
  check('order created (INTEREST)', !!orderId && r.json?.data?.status === 'INTEREST', r.text);
  r = await req('PATCH', '/api/orders/' + orderId + '/status', { status: 'ACCEPTED' }, sellerToken2);
  check('seller accepted -> ACCEPTED', r.status === 200 && r.json?.data?.status === 'ACCEPTED', r.text);

  note('=== 1) seller cannot propose listing-violating terms ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'TRON', asset: 'TRX', amount: '999' }, sellerToken2);
  check('amount above listing max rejected', r.status === 400 && /maximum/.test(r.text), r.text);
  r = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'TRON', asset: 'TRX', amount: '0.5' }, sellerToken2);
  check('amount below listing min rejected', r.status === 400 && /minimum/.test(r.text), r.text);
  let o = await prisma.order.findUnique({ where: { id: orderId } });
  check('order still ACCEPTED, no terms recorded', o.status === 'ACCEPTED' && !o.escrowAsset && !o.expectedCryptoAmount, JSON.stringify({s:o.status,a:o.escrowAsset,amt:o.expectedCryptoAmount?.toString()}));

  note('=== 2) in-band proposal only PROPOSES (no intent, no fund path) ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'TRON', asset: 'TRX', amount: '10' }, sellerToken2);
  check('valid proposal ok', r.status === 200, r.text);
  check('proposal returns requiresBuyerAcceptance, no intent', r.json?.data?.requiresBuyerAcceptance === true && !r.json?.data?.intentId, r.text);
  const termsHash10 = r.json?.data?.termsHash;
  check('proposal response carries a 64-char termsHash', typeof termsHash10 === 'string' && /^[0-9a-f]{64}$/.test(termsHash10), JSON.stringify(termsHash10));
  o = await prisma.order.findUnique({ where: { id: orderId } });
  check('status still ACCEPTED with terms recorded unagreed', o.status === 'ACCEPTED' && o.expectedCryptoAmount?.toString() === '10' && o.buyerAgreedAt === null, JSON.stringify({s:o.status,amt:o.expectedCryptoAmount?.toString(),agreed:o.buyerAgreedAt}));
  const intents0 = await prisma.depositIntent.count({ where: { orderId } });
  check('no deposit intent minted at proposal', intents0 === 0, String(intents0));

  note('=== 3) fund-from-balance impossible before buyer accepts ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/fund-from-balance', {}, sellerToken2);
  check('fund-from-balance refused pre-accept', r.status >= 400, r.status + ' ' + r.text);
  o = await prisma.order.findUnique({ where: { id: orderId } });
  check('order not locked', o.status !== 'CRYPTO_LOCKED' && !o.lockedAmount, o.status);

  note('=== 4) seller cannot accept own terms; outsider cannot accept ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: termsHash10 }, sellerToken2);
  check('seller self-accept refused (403)', r.status === 403, r.status + ' ' + r.text);
  r = await req('GET', '/api/orders/' + orderId, undefined, buyerToken2);
  check('order GET exposes the current termsHash to the buyer', r.status === 200 && r.json?.data?.termsHash === termsHash10, r.status + ' ' + r.text);

  note('=== 4a) accept-terms requires a correct terms hash ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', {}, buyerToken2);
  check('accept without termsHash refused (400)', r.status === 400, r.status + ' ' + r.text);
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: 'not-a-hash' }, buyerToken2);
  check('accept with malformed termsHash refused (400)', r.status === 400, r.status + ' ' + r.text);
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: 'a'.repeat(64) }, buyerToken2);
  check('accept with wrong termsHash refused (409 conflict)', r.status === 409, r.status + ' ' + r.text);
  o = await prisma.order.findUnique({ where: { id: orderId } });
  check('refused accepts leave no agreement hash and no intent', o.status === 'ACCEPTED' && o.buyerAgreedAt === null && o.buyerAgreedTermsHash === null && (await prisma.depositIntent.count({ where: { orderId } })) === 0, JSON.stringify({s:o.status, agreed:o.buyerAgreedAt, hash:o.buyerAgreedTermsHash}));

  note('=== 4b) seller re-proposes different terms right before the click ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'TRON', asset: 'TRX', amount: '12' }, sellerToken2);
  const termsHash12 = r.json?.data?.termsHash;
  check('re-proposal to 12 ok with a new termsHash', r.status === 200 && typeof termsHash12 === 'string' && /^[0-9a-f]{64}$/.test(termsHash12) && termsHash12 !== termsHash10, r.text);
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: termsHash10 }, buyerToken2);
  check('accept carrying the pre-re-proposal hash refused (409)', r.status === 409, r.status + ' ' + r.text);
  o = await prisma.order.findUnique({ where: { id: orderId } });
  check('order still ACCEPTED at 12 with no agreement/intent', o.status === 'ACCEPTED' && o.expectedCryptoAmount?.toString() === '12' && o.buyerAgreedAt === null && (await prisma.depositIntent.count({ where: { orderId } })) === 0, JSON.stringify({s:o.status, amt:o.expectedCryptoAmount?.toString(), agreed:o.buyerAgreedAt}));

  note('=== 4c) identical re-proposal still bumps the version and invalidates the hash ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'TRON', asset: 'TRX', amount: '12' }, sellerToken2);
  const termsHash12b = r.json?.data?.termsHash;
  check('identical re-proposal yields a different termsHash (version bound)', r.status === 200 && typeof termsHash12b === 'string' && /^[0-9a-f]{64}$/.test(termsHash12b) && termsHash12b !== termsHash12, r.text);
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: termsHash12 }, buyerToken2);
  check('accept with the pre-identical-re-proposal hash refused (409)', r.status === 409, r.status + ' ' + r.text);
  r = await req('GET', '/api/orders/' + orderId, undefined, buyerToken2);
  check('order GET now returns the latest termsHash', r.status === 200 && r.json?.data?.termsHash === termsHash12b, r.status + ' ' + r.text);
  o = await prisma.order.findUnique({ where: { id: orderId } });
  check('still ACCEPTED, no agreement/intent after identical re-proposal', o.status === 'ACCEPTED' && o.buyerAgreedAt === null && (await prisma.depositIntent.count({ where: { orderId } })) === 0, JSON.stringify({s:o.status, agreed:o.buyerAgreedAt}));

  note('=== 5) buyer accepts the CURRENT terms -> AWAITING_DEPOSIT + intent minted ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: termsHash12b }, buyerToken2);
  check('buyer accept ok', r.status === 200 && r.json?.data?.status === 'AWAITING_DEPOSIT' && !!r.json?.data?.intentId && !!r.json?.data?.depositAddress && r.json?.data?.termsHash === termsHash12b, r.text);
  o = await prisma.order.findUnique({ where: { id: orderId } });
  check('agreement snapshot recorded with accepted terms hash', !!o.buyerAgreedAt && o.buyerAgreedAsset === 'TRX' && o.buyerAgreedNetwork === 'TRON' && o.buyerAgreedAmount?.toString() === '12' && o.buyerAgreedTermsHash === termsHash12b, JSON.stringify({a:o.buyerAgreedAt,asset:o.buyerAgreedAsset,amt:o.buyerAgreedAmount?.toString(),hash:o.buyerAgreedTermsHash}));
  const intents1 = await prisma.depositIntent.count({ where: { orderId } });
  check('exactly one deposit intent after accept', intents1 === 1, String(intents1));

  note('=== 6) double-accept refused; re-proposal after accept refused ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/accept-terms', { termsHash: termsHash12b }, buyerToken2);
  check('second accept refused', r.status >= 400, r.status + ' ' + r.text);
  r = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'TRON', asset: 'TRX', amount: '20' }, sellerToken2);
  check('seller re-proposal after buyer accepted refused', r.status >= 400, r.status + ' ' + r.text);

  note('=== 7) happy path: seller funds from balance after accept ===');
  r = await req('POST', '/api/escrow/orders/' + orderId + '/fund-from-balance', {}, sellerToken2);
  check('fund-from-balance ok after accept', r.status === 200 && r.json?.data?.status === 'CRYPTO_LOCKED' && r.json?.data?.lockedAmount?.toString() === '12', r.text);
  const bal = (await req('GET', '/api/escrow/wallet/balance?network=TRON&asset=TRX', undefined, sellerToken2)).json?.data?.balance;
  check('seller balance debited 100 -> 88', bal === '88', bal);

  note('=== 8) listing-asset mismatch order: seller substituting another asset is rejected ===');
  const listing2 = await prisma.listing.create({ data: { title: 'Escrow terms listing two', description: 'second fixture', price: '100', currency: 'USD', asset: 'TRX', minAmount: '1', maxAmount: '50', status: 'ACTIVE', images: [], sellerId, categoryId: cat.id } });
  const o2 = await prisma.order.create({ data: { listingId: listing2.id, buyerId, sellerId, status: 'ACCEPTED', fiatPriceSnapshot: '100', fiatCurrency: 'USD' } });
  r = await req('POST', '/api/escrow/orders/' + o2.id + '/setup', { network: 'SEPOLIA', asset: 'ETH', amount: '1' }, sellerToken2);
  check('ETH escrow for TRX listing rejected', r.status === 400 && /listing asset/.test(r.text), r.status + ' ' + r.text);
  const o2after = await prisma.order.findUnique({ where: { id: o2.id } });
  check('mismatched order untouched', o2after.status === 'ACCEPTED' && !o2after.escrowAsset, JSON.stringify({s:o2after.status,a:o2after.escrowAsset}));
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary ===');
console.log(FAILED === 0 ? 'ALL ESCROW-TERMS CHECKS PASSED' : 'SOME ESCROW-TERMS CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
