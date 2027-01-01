// End-to-end regression (runs INSIDE the compose network, dev image):
//   2FA enrollment could never succeed because the controller dropped the
//   account password. Verifies against the live Dockerized api:
//     1. enroll without password -> 400 (schema requires password);
//     2. enroll with wrong password -> 401;
//     3. enroll with the right password -> 200 + secret;
//     4. confirm with wrong password -> 401;
//     5. confirm with right password + valid code -> 200, totpEnabledAt set;
//     6. after enrollment a TOTP-gated action (payout address registration)
//        is usable and /2fa/status reports enabled.
import { createHmac } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const API = process.env.API_URL || 'http://api:3000';
const prisma = new PrismaClient({ log: ['error'] });
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log('PASS: ' + name);
  else { failed++; console.log('FAIL: ' + name + (detail ? ' :: ' + detail : '')); }
}
async function req(method, path, token, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* non-json */ }
    if (res.status === 429 && attempt < 12) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(65_000, retryAfter * 1000) : 7_000;
      await new Promise((ok) => setTimeout(ok, waitMs));
      continue;
    }
    return { status: res.status, json, text };
  }
}
async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(API + '/health'); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error('api never became healthy');
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(s) {
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpAt(secret, unixSeconds) {
  const step = Math.floor(unixSeconds / 30);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
  return code;
}
try {
  await waitHealth();
  const suf = String(Date.now());
  const email = 'totp' + suf + '@example.com';
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  const wrongPw = 'Wr0ng' + suf + 'Passw0rd!';
  let r = await req('POST', '/api/auth/register', null, { email, password: pw });
  let token = r.json?.data?.accessToken ?? r.json?.accessToken;
  const created = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  const userId = created?.id;
  check('registered', !!userId, r.status + ' ' + r.text);
  if (userId && !token) {
    await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    r = await req('POST', '/api/auth/login', null, { email, password: pw });
    token = r.json?.data?.accessToken ?? r.json?.accessToken;
  }
  check('logged in', !!token, r.status + ' ' + r.text);

  r = await req('POST', '/api/auth/2fa/enroll', token, {});
  check('enroll without password rejected (400)', r.status === 400, r.status + ' ' + r.text);

  r = await req('POST', '/api/auth/2fa/enroll', token, { password: wrongPw });
  check('enroll with wrong password rejected (401)', r.status === 401, r.status + ' ' + r.text);

  r = await req('POST', '/api/auth/2fa/enroll', token, { password: pw });
  const secret = r.json?.data?.secret;
  check('enroll with password succeeds with secret', r.status === 200 && !!secret, r.status + ' ' + r.text);

  const code = totpAt(secret, Math.floor(Date.now() / 1000));
  r = await req('POST', '/api/auth/2fa/confirm', token, { code });
  check('confirm without password rejected (400)', r.status === 400, r.status + ' ' + r.text);

  r = await req('POST', '/api/auth/2fa/confirm', token, { code, password: wrongPw });
  check('confirm with wrong password rejected (401)', r.status === 401, r.status + ' ' + r.text);

  r = await req('POST', '/api/auth/2fa/confirm', token, { code, password: pw });
  check('confirm with password succeeds', r.status === 200, r.status + ' ' + r.text);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { totpEnabledAt: true } });
  check('totpEnabledAt set in DB', !!user?.totpEnabledAt, String(user?.totpEnabledAt));

  r = await req('GET', '/api/auth/2fa/status', token);
  check('2fa status reports enabled', r.status === 200 && r.json?.data?.totpEnabled === true, r.status + ' ' + r.text);

  // TOTP-gated action now reachable with the enrolled factor (validation-level:
  // the address is deliberately malformed so we prove the gate passes and the
  // request reaches address validation, not 403 TOTP_REQUIRED).
  r = await req('POST', '/api/escrow/payout-address', token, { network: 'TRON', address: 'not-an-address', code: totpAt(secret, Math.floor(Date.now() / 1000)) });
  check('payout-address request reaches validation (not TOTP-blocked)', r.status === 400, r.status + ' ' + r.text.slice(0, 200));
} catch (err) {
  failed++;
  console.log('ERROR: ' + (err && err.stack || err));
} finally {
  await prisma.$disconnect();
}
console.log(failed ? 'TOTP ENROLL CHECKS FAILED' : 'ALL TOTP ENROLL CHECKS PASSED');
process.exit(failed ? 1 : 0);
