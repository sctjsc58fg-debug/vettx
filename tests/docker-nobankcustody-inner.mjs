// Live Docker regression: bank/IBAN custody fully removed (#8 follow-up).
// Asserts over HTTP against the built api service:
//  - all three payment-details endpoints are GONE (404) for party/moderator/
//    admin — the platform never collects bank details (off-platform exchange;
//    escrow locks crypto until the seller confirms receipt);
//  - moderator order view masks buyerPayoutAddress; admin/party see it full;
//  - every staff list endpoint works for ADMIN (no 500/403 errors) and no
//    response deep-contains credential/payment-secret keys.
// Run inside Docker against the BUILT api image on the compose network:
//   docker run --rm --network p2p-marketplace-api_default \
//     -e DATABASE_URL=... -e API_BASE=http://api:3000 \
//     -v "$PWD/tests/docker-nobankcustody-inner.mjs:/app/test.mjs:ro" \
//     --entrypoint node p2p-marketplace-api-api:latest /app/test.mjs
import { PrismaClient } from '@prisma/client';

const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 500))); if (!c) FAILED = 1; };

const FORBIDDEN_KEYS = ['passwordHash', 'totpSecretEnc', 'totpSecret', 'recoveryCodes', 'codeHash', 'accountNumber', 'iban', 'accountNumberEnc', 'ibanEnc', 'auditEnc', 'mnemonic', 'privateKey', 'walletMasterSecret', 'webhookSecret'];
function deepKeys(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach((x) => deepKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) { out.add(k); deepKeys(val, out); }
  return out;
}
const leaksForbidden = (json) => FORBIDDEN_KEYS.filter((k) => deepKeys(json).has(k));

async function req(m, p, b, t) {
  const h = { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
  const r = await fetch(BASE + p, { method: m, headers: h, body: b !== undefined ? JSON.stringify(b) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}
async function waitHealth() {
  for (let i = 0; i < 30; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) return; } catch {} await new Promise((s) => setTimeout(s, 2000)); }
  throw new Error('api never healthy at ' + BASE);
}
async function makeUser(suf, tag, role) {
  const email = `nb${suf}-${tag}@example.com`;
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  let r = await req('POST', '/api/auth/register', { email, password: pw });
  const id = r.json?.data?.user?.id;
  if (!id) throw new Error('register failed ' + tag + ': ' + r.text);
  await prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date(), ...(role ? { role } : {}) } });
  r = await req('POST', '/api/auth/login', { email, password: pw });
  const token = r.json?.data?.accessToken;
  if (!token) throw new Error('login failed ' + tag + ': ' + r.text);
  return { id, token };
}

const suf = String(Date.now());
let admin, mod, buyer, seller, outsider, cat, listing, orderDisputed;
try {
  await waitHealth();
  // Model really is gone from the built Prisma client.
  check('Prisma client has no orderPaymentDetails model', typeof prisma.orderPaymentDetails === 'undefined');

  admin = await makeUser(suf, 'admin', 'ADMIN');
  mod = await makeUser(suf, 'mod', 'MODERATOR');
  buyer = await makeUser(suf, 'buyer', null);
  seller = await makeUser(suf, 'seller', null);
  outsider = await makeUser(suf, 'outsider', null);

  cat = await prisma.category.create({ data: { name: 'nb-cat-' + suf, slug: 'nb-cat-' + suf } });
  listing = await prisma.listing.create({ data: { title: 'nb listing ' + suf, description: 'x', price: '100', currency: 'USD', categoryId: cat.id, sellerId: seller.id, status: 'ACTIVE' } });
  const payoutAddr = '0x' + 'ef'.repeat(20);
  orderDisputed = await prisma.order.create({ data: { listingId: listing.id, buyerId: buyer.id, sellerId: seller.id, status: 'DISPUTED', escrowNetwork: 'SEPOLIA', escrowAsset: 'USDT', buyerPayoutAddress: payoutAddr } });
  await prisma.dispute.create({ data: { orderId: orderDisputed.id, openedById: buyer.id, reason: 'nb dispute ' + suf, status: 'OPEN' } });
  await prisma.report.create({ data: { reporterId: buyer.id, listingId: listing.id, reason: 'nb report', details: 'nb details', status: 'PENDING' } });

  // --- payment-details endpoints removed for every role/method (404, no data)
  const pdBody = { method: 'BANK_TRANSFER', accountHolder: 'Seller NB', bankName: 'TestBank', accountNumber: '9876543210', iban: 'DE89370400440532013000', currency: 'USD' };
  for (const [name, tok] of [['party', buyer.token], ['moderator', mod.token], ['admin', admin.token], ['outsider', outsider.token]]) {
    let r = await req('POST', `/api/escrow/orders/${orderDisputed.id}/payment-details`, pdBody, tok);
    check(`payment-details POST removed (${name}) -> 404`, r.status === 404 && leaksForbidden(r.json).length === 0, r.text);
    r = await req('GET', `/api/escrow/orders/${orderDisputed.id}/payment-details`, undefined, tok);
    check(`payment-details GET removed (${name}) -> 404`, r.status === 404, r.text);
    r = await req('POST', `/api/escrow/orders/${orderDisputed.id}/payment-details/confirm`, {}, tok);
    check(`payment-details confirm removed (${name}) -> 404`, r.status === 404, r.text);
  }

  // --- order view masking tiers
  let r = await req('GET', `/api/orders/${orderDisputed.id}`, undefined, mod.token);
  check('moderator order: buyerPayoutAddress masked', r.status === 200 && r.json?.data?.buyerPayoutAddress === null && !!r.json?.data?.buyerPayoutAddressMasked, r.text.slice(0, 300));
  r = await req('GET', `/api/orders/${orderDisputed.id}`, undefined, admin.token);
  check('admin order: full buyerPayoutAddress, no error', r.status === 200 && r.json?.data?.buyerPayoutAddress === payoutAddr, 'status=' + r.status + ' ' + r.text.slice(0, 200));
  r = await req('GET', `/api/orders/${orderDisputed.id}`, undefined, buyer.token);
  check('party order: full buyerPayoutAddress', r.status === 200 && r.json?.data?.buyerPayoutAddress === payoutAddr, r.text.slice(0, 200));

  // --- admin sweep: staff endpoints work for ADMIN, zero secret keys
  const sweep = [
    ['admin users', '/api/admin/users?page=1&limit=5', admin.token],
    ['admin reports (admin)', '/api/admin/reports?page=1&limit=5', admin.token],
    ['admin reports (mod)', '/api/admin/reports?page=1&limit=5', mod.token],
    ['escrow overview (admin)', '/api/escrow/admin/escrow?page=1&limit=5', admin.token],
    ['escrow overview (mod)', '/api/escrow/admin/escrow?page=1&limit=5', mod.token],
    ['settlement batches (admin)', '/api/escrow/admin/settlement-batches?page=1&limit=5', admin.token],
    ['settlement batches (mod)', '/api/escrow/admin/settlement-batches?page=1&limit=5', mod.token],
    ['pool epochs (admin)', '/api/escrow/admin/pool/epochs?page=1&limit=5', admin.token],
    ['pool epochs (mod)', '/api/escrow/admin/pool/epochs?page=1&limit=5', mod.token],
    ['categories (public)', '/api/admin/categories?page=1&limit=5', undefined],
    ['order ledger (admin)', `/api/escrow/orders/${orderDisputed.id}/ledger?page=1&limit=5`, admin.token],
    ['order ledger (mod)', `/api/escrow/orders/${orderDisputed.id}/ledger?page=1&limit=5`, mod.token],
  ];
  for (const [name, url, tok] of sweep) {
    const rr = await req('GET', url, undefined, tok);
    const bad = leaksForbidden(rr.json);
    const seedLeak = name.includes('(mod)') && name.includes('epochs') && deepKeys(rr.json).has('shuffleSeed');
    check(`staff sweep ${name}: 200 + no secrets`, rr.status === 200 && bad.length === 0 && !seedLeak, `status=${rr.status} bad=${JSON.stringify(bad)} seedLeak=${seedLeak} body=${rr.text.slice(0, 200)}`);
  }
  r = await req('GET', '/api/admin/users?page=1&limit=100', undefined, admin.token);
  check('admin users list contains seeded users, no hashes', (r.json?.data || []).some((u) => u.id === buyer.id) && (r.json?.data || []).every((u) => !('passwordHash' in u) && !('totpSecretEnc' in u)), r.text.slice(0, 200));
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  try {
    if (orderDisputed) await prisma.order.delete({ where: { id: orderDisputed.id } }).catch(() => {});
    if (listing) await prisma.listing.delete({ where: { id: listing.id } }).catch(() => {});
    if (cat) await prisma.category.delete({ where: { id: cat.id } }).catch(() => {});
    for (const u of [admin, mod, buyer, seller, outsider]) if (u?.id) await prisma.user.delete({ where: { id: u.id } }).catch(() => {});
  } catch (e) { console.log('cleanup warn', e?.message); }
  await prisma.$disconnect().catch(() => undefined);
}
console.log(FAILED === 0 ? 'ALL NO-BANK-CUSTODY CHECKS PASSED' : 'SOME NO-BANK-CUSTODY CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
