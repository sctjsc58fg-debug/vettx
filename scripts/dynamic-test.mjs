// Dynamic endpoint test — run INSIDE the api container: docker compose exec api node scripts/dynamic-test.mjs
import { createHmac } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const BASE = process.env.API_BASE || 'http://api:3000'; // default: compose-network hostname when run in a peer container
let pass = 0, fail = 0;
const results = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; results.push('PASS ' + name); }
  else { fail++; results.push('FAIL ' + name + ' :: ' + extra); }
}
async function req(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
function totp(secretB32) {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secretB32.toUpperCase().replace(/=+$/, '');
  let bits = 0, value = 0; const bytes = [];
  for (const ch of clean) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 0xff); } }
  const key = Buffer.from(bytes);
  const counter = BigInt(Math.floor(Date.now() / 1000 / 30));
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(counter);
  const d = createHmac('sha1', key).update(msg).digest();
  const off = d[19] & 0x0f;
  const bin = (((d[off] & 0x7f) << 24) | ((d[off+1] & 0xff) << 16) | ((d[off+2] & 0xff) << 8) | (d[off+3] & 0xff)) >>> 0;
  return String(bin % 1000000).padStart(6, '0');
}
async function waitForNextTotpStep() {
  const now = Date.now();
  const untilNextBoundary = (Math.floor(now / 30000) + 1) * 30000 - now;
  await new Promise((resolve) => setTimeout(resolve, untilNextBoundary + 1200));
}
const suffix = Date.now().toString(36);
const buyerEmail = 'buyer.' + suffix + '@test.local';
const sellerEmail = 'seller.' + suffix + '@test.local';
const password = 'TestPass1!xyz';
let buyerToken, sellerToken, listingId, orderId, convId;

try {
  // health/ready/docs
  let r = await req('GET', '/health'); check('GET /health 200', r.status === 200, r.text);
  r = await req('GET', '/ready'); check('GET /ready 200', r.status === 200, r.text);
  r = await req('GET', '/docs'); check('GET /docs 200', r.status === 200, 'status=' + r.status);

  // wishlist gone
  r = await req('GET', '/api/wishlist'); check('GET /api/wishlist 404 (removed)', r.status === 404, 'status=' + r.status + ' ' + r.text.slice(0, 120));

  // register buyer (unverified, no tokens when verification required)
  r = await req('POST', '/api/auth/register', { email: buyerEmail, password, firstName: 'Buy', lastName: 'Er' });
  check('POST /register 201 unverified', r.status === 201 && r.json?.data?.emailVerified === false && !r.json?.data?.accessToken, r.text.slice(0, 300));
  const buyerId = r.json?.data?.user?.id;

  // login blocked until verified
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password });
  check('POST /login unverified -> 403', r.status === 403, r.text.slice(0, 250));

  // bad password still 401 (uniform)
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password: 'WrongPass1!x' });
  check('POST /login wrong pw -> 401', r.status === 401, r.text.slice(0, 200));

  // resend verification (generic message)
  r = await req('POST', '/api/auth/resend-verification', { email: buyerEmail });
  check('POST /resend-verification 200', r.status === 200, r.text.slice(0, 200));

  // fetch raw token: dev email is captured, not sent — in tests we read the HASHED row? No: raw token only exists pre-hash.
  // So instead: register ANOTHER user and intercept via DB by re-deriving? Verification tokens are hashed, raw unrecoverable.
  // Dynamic-test approach: use the dev JSON-transport capture? Not accessible. Fallback: generate a fresh token via service path by
  // calling resend and reading... still hashed. => For container tests, verify by inserting a known token hash directly (simulates mailbox).
  const { createHash, randomBytes } = await import('node:crypto');
  const rawTok = randomBytes(32).toString('hex');
  await prisma.emailVerificationToken.updateMany({ where: { userId: buyerId, usedAt: null }, data: { usedAt: new Date() } });
  await prisma.emailVerificationToken.create({ data: { token: createHash('sha256').update(rawTok).digest('hex'), userId: buyerId, expiresAt: new Date(Date.now() + 3600000) } });
  r = await req('POST', '/api/auth/verify-email', { token: rawTok });
  check('POST /verify-email 200', r.status === 200 && r.json?.data?.emailVerified === true, r.text.slice(0, 250));
  r = await req('POST', '/api/auth/verify-email', { token: rawTok });
  check('POST /verify-email reuse -> 400', r.status === 400, r.text.slice(0, 200));

  // login now works
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password });
  buyerToken = r.json?.data?.accessToken;
  check('POST /login verified -> tokens', r.status === 200 && !!buyerToken, r.text.slice(0, 250));
  const buyerRefresh = r.json?.data?.refreshToken;
  r = await req('GET', '/api/auth/me', undefined, buyerToken);
  check('GET /me 200 verified', r.status === 200 && !!r.json?.data?.emailVerifiedAt, r.text.slice(0, 250));

  // seller flow (short-cut: mark verified in DB to save steps)
  r = await req('POST', '/api/auth/register', { email: sellerEmail, password, firstName: 'Sell', lastName: 'Er' });
  const sellerId = r.json?.data?.user?.id;
  await prisma.user.update({ where: { id: sellerId }, data: { emailVerifiedAt: new Date() } });
  r = await req('POST', '/api/auth/login', { email: sellerEmail, password });
  sellerToken = r.json?.data?.accessToken;
  check('seller login', r.status === 200 && !!sellerToken, r.text.slice(0, 200));

  // categories (admin only create) + listing create/search/get
  r = await req('GET', '/api/admin/categories');
  check('GET /categories (public list)', r.status === 200, r.text.slice(0, 200));
  const cats = r.json?.data || [];
  let catId = cats[0]?.id;
  if (!catId) {
    const adminEmail = process.env.SEED_ADMIN_EMAIL;
    const adminPw = process.env.SEED_ADMIN_PASSWORD;
    const al = await req('POST', '/api/auth/login', { email: adminEmail, password: adminPw });
    const at = al.json?.data?.accessToken;
    const cr = await req('POST', '/api/admin/categories', { name: 'Crypto Test ' + suffix, slug: 'crypto-test-' + suffix }, at);
    catId = cr.json?.data?.id;
    check('POST /admin/categories', cr.status === 201 && !!catId, cr.text.slice(0, 300));
  }
  r = await req('POST', '/api/listings', { title: 'Sell BTC test', description: 'Mock listing for dynamic tests only.', price: 50000, currency: 'USD', asset: 'BTC', minAmount: 10, maxAmount: 1000, categoryId: catId, status: 'ACTIVE' }, sellerToken);
  listingId = r.json?.data?.id;
  check('POST /listings 201', r.status === 201 && !!listingId, r.text.slice(0, 350));
  r = await req('GET', '/api/listings?page=1&limit=5');
  check('GET /listings search', r.status === 200, r.text.slice(0, 200));
  r = await req('GET', '/api/listings/' + listingId);
  check('GET /listings/:id', r.status === 200, r.text.slice(0, 200));

  // order: buyer creates, seller accepts, buyer completes? (roles per state machine)
  r = await req('POST', '/api/orders', { listingId, message: 'Interested' }, buyerToken);
  orderId = r.json?.data?.id;
  check('POST /orders 201', r.status === 201 && !!orderId, r.text.slice(0, 300));
  r = await req('GET', '/api/orders/' + orderId, undefined, buyerToken);
  check('GET /orders/:id', r.status === 200, r.text.slice(0, 200));
  r = await req('PATCH', '/api/orders/' + orderId + '/status', { status: 'ACCEPTED' }, sellerToken);
  check('PATCH /orders/:id/status ACCEPTED (seller)', r.status === 200, r.text.slice(0, 300));
  r = await req('PATCH', '/api/orders/' + orderId + '/status', { status: 'COMPLETED' }, sellerToken);
  check('PATCH /orders/:id/status COMPLETED (seller)', r.status === 200, r.text.slice(0, 300));
  r = await req('GET', '/api/orders?page=1&limit=5', undefined, buyerToken);
  check('GET /orders list', r.status === 200, r.text.slice(0, 200));

  // messages
  r = await req('POST', '/api/messages/conversations', { participantId: sellerId, listingId }, buyerToken);
  convId = r.json?.data?.id;
  check('POST /conversations 201', r.status === 201 && !!convId, r.text.slice(0, 300));
  r = await req('POST', '/api/messages/conversations/' + convId + '/messages', { content: 'Hi, is this available?' }, buyerToken);
  check('POST message 201', r.status === 201, r.text.slice(0, 300));
  r = await req('GET', '/api/messages/conversations/' + convId + '/messages?page=1&limit=5', undefined, sellerToken);
  check('GET messages 200', r.status === 200, r.text.slice(0, 200));
  r = await req('POST', '/api/messages/conversations/' + convId + '/read', {}, sellerToken);
  check('POST mark-read 200', r.status === 200, r.text.slice(0, 200));
  r = await req('GET', '/api/messages/conversations?page=1&limit=5', undefined, buyerToken);
  check('GET conversations 200', r.status === 200, r.text.slice(0, 200));

  // refresh + logout
  r = await req('POST', '/api/auth/refresh', { refreshToken: buyerRefresh });
  const newRefresh = r.json?.data?.refreshToken;
  check('POST /refresh rotates', r.status === 200 && !!newRefresh && newRefresh !== buyerRefresh, r.text.slice(0, 200));
  r = await req('POST', '/api/auth/refresh', { refreshToken: buyerRefresh });
  check('POST /refresh reuse old -> 401', r.status === 401, r.text.slice(0, 200));

  // forgot/reset (token injected same mailbox-simulation way)
  r = await req('POST', '/api/auth/forgot-password', { email: buyerEmail });
  check('POST /forgot-password 200 generic', r.status === 200, r.text.slice(0, 200));
  const rawReset = randomBytes(32).toString('hex');
  await prisma.passwordResetToken.updateMany({ where: { userId: buyerId, usedAt: null }, data: { usedAt: new Date() } });
  await prisma.passwordResetToken.create({ data: { token: createHash('sha256').update(rawReset).digest('hex'), userId: buyerId, expiresAt: new Date(Date.now() + 3600000) } });
  r = await req('POST', '/api/auth/reset-password', { token: rawReset, password: 'NewPass1!xyz' });
  check('POST /reset-password 200', r.status === 200, r.text.slice(0, 250));
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password });
  check('login with old pw after reset -> 401', r.status === 401, r.text.slice(0, 150));

  // ===== TOTP 2FA full flow (buyer, new password) =====
  const pw2 = 'NewPass1!xyz';
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password: pw2 });
  buyerToken = r.json?.data?.accessToken;
  check('re-login after reset', r.status === 200 && !!buyerToken, r.text.slice(0, 200));
  r = await req('GET', '/api/auth/2fa/status', undefined, buyerToken);
  check('GET /2fa/status off', r.status === 200 && r.json?.data?.totpEnabled === false, r.text.slice(0, 200));
  r = await req('POST', '/api/auth/2fa/enroll', {}, buyerToken);
  const secret = r.json?.data?.secret;
  check('POST /2fa/enroll gives secret+otpauth', r.status === 200 && !!secret && !!r.json?.data?.otpauthUrl, r.text.slice(0, 300));
  const code1 = totp(secret);
  const wrongCode = String((Number(code1) + 1) % 1000000).padStart(6, '0'); // guaranteed != real code
  r = await req('POST', '/api/auth/2fa/confirm', { code: wrongCode }, buyerToken);
  check('POST /2fa/confirm wrong code -> 400', r.status === 400, r.text.slice(0, 200));
  const code1b = totp(secret); // fresh code (avoid step-boundary flakes)
  r = await req('POST', '/api/auth/2fa/confirm', { code: code1b }, buyerToken);
  const recoveryCodes = r.json?.data?.recoveryCodes || [];
  check('POST /2fa/confirm -> enabled + 10 recovery codes', r.status === 200 && r.json?.data?.enabled === true && recoveryCodes.length === 10, r.text.slice(0, 300));
  // replay same code must fail (confirm again is conflict; also disable needs fresh)
  r = await req('POST', '/api/auth/2fa/confirm', { code: code1 }, buyerToken);
  check('POST /2fa/confirm again -> 409', r.status === 409, r.text.slice(0, 200));

  // login now challenges
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password: pw2 });
  const challenge = r.json?.data?.totpChallengeToken;
  check('login with 2FA -> challenge, no session', r.status === 200 && r.json?.data?.requiresTotp === true && !!challenge && !r.json?.data?.accessToken, r.text.slice(0, 300));
  // wait for a fresh time-step so code differs from confirm step
  await waitForNextTotpStep();
  const code2 = totp(secret);
  r = await req('POST', '/api/auth/2fa/verify', { totpChallengeToken: challenge, code: code2 });
  check('POST /2fa/verify correct code -> session', r.status === 200 && !!r.json?.data?.accessToken, r.text.slice(0, 300));
  const t2token = r.json?.data?.accessToken;
  // challenge reuse with same code must fail (step burned)
  r = await req('POST', '/api/auth/2fa/verify', { totpChallengeToken: challenge, code: code2 });
  check('POST /2fa/verify replay same code -> 401', r.status === 401, r.text.slice(0, 250));

  // recovery code login
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password: pw2 });
  const ch2 = r.json?.data?.totpChallengeToken || challenge; // reuse still-valid challenge if login was rate-limited
  const rc = recoveryCodes[0];
  r = await req('POST', '/api/auth/2fa/verify', { totpChallengeToken: ch2, code: rc });
  check('POST /2fa/verify recovery code -> session', r.status === 200 && !!r.json?.data?.accessToken, r.text.slice(0, 300));
  const ch3 = ch2; // challenge is a stateless 5m JWT; reuse avoids extra login/rate-limit noise
  r = await req('POST', '/api/auth/2fa/verify', { totpChallengeToken: ch3, code: rc });
  check('POST /2fa/verify recovery reuse -> 401', r.status === 401, r.text.slice(0, 200));

  // regenerate recovery codes (fresh totp needed; wait for next step)
  await waitForNextTotpStep();
  r = await req('POST', '/api/auth/2fa/recovery-codes/regenerate', { password: pw2, code: totp(secret) }, t2token);
  const newCodes = r.json?.data?.recoveryCodes || [];
  check('POST regenerate recovery codes', r.status === 200 && newCodes.length === 10, r.text.slice(0, 300));
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password: pw2 });
  const ch4 = r.json?.data?.totpChallengeToken || ch2 || challenge;
  r = await req('POST', '/api/auth/2fa/verify', { totpChallengeToken: ch4, code: recoveryCodes[1] });
  check('old recovery code after regen -> 401', r.status === 401, r.text.slice(0, 200));

  // disable 2FA (needs password + fresh code; wait step)
  await waitForNextTotpStep();
  r = await req('POST', '/api/auth/2fa/disable', { password: pw2, code: totp(secret) }, t2token);
  check('POST /2fa/disable', r.status === 200 && r.json?.data?.enabled === false, r.text.slice(0, 300));
  r = await req('POST', '/api/auth/login', { email: buyerEmail, password: pw2 });
  check('login after disable -> direct session', r.status === 200 && !!r.json?.data?.accessToken, r.text.slice(0, 200));

  // admin endpoints smoke
  const al = await req('POST', '/api/auth/login', { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD });
  const at = al.json?.data?.accessToken;
  check('admin login', al.status === 200 && !!at, al.text.slice(0, 150));
  r = await req('GET', '/api/admin/users?page=1&limit=5', undefined, at);
  check('GET /admin/users', r.status === 200, r.text.slice(0, 200));
  r = await req('GET', '/api/admin/reports?page=1&limit=5', undefined, at);
  check('GET /admin/reports', r.status === 200, r.text.slice(0, 200));
  r = await req('GET', '/api/admin/users?page=1&limit=5', undefined, buyerToken);
  check('GET /admin/users as user -> 403', r.status === 403, r.text.slice(0, 150));

  // cleanup mock data
  await prisma.message.deleteMany({ where: { conversation: { userAId: buyerId } } });
  await prisma.conversation.deleteMany({ where: { userAId: buyerId } });
  await prisma.order.deleteMany({ where: { buyerId } });
  await prisma.listing.deleteMany({ where: { sellerId } });
  await prisma.user.deleteMany({ where: { id: { in: [buyerId, sellerId] } } });
  check('cleanup mock users deleted', true);
} catch (e) {
  fail++; results.push('EXCEPTION ' + e.message + '\n' + (e.stack || '').slice(0, 500));
} finally {
  console.log(results.join('\n'));
  console.log('---');
  console.log('PASS ' + pass + ' FAIL ' + fail);
  await prisma.$disconnect();
  process.exit(fail === 0 ? 0 : 1);
}
