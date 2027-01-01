// Dynamic regression (inside Docker, main-built image): pool withdraw must
// enforce the same ban + TOTP step-up + USD withdrawal caps as escrow
// requestWithdrawal. Pre-fix it enforced none of them.
//   node docker-poolwithdraw-inner.mjs [vuln|fixed]
// Runs with cwd=/app in the runner image (Prisma + dist totp utils available).
// /data = tron_stubdata volume shared with tron-stub.
import { writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { totpCodeAt } from '/app/dist/utils/totp.js';

const MODE = process.argv[2] || 'fixed';
const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 400))); if (!c) FAILED = 1; };
const note = (s) => console.log('[poolwd-test] ' + s);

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
const balance = async (t) => (await req('GET', '/api/escrow/wallet/balance?network=TRON&asset=TRX', undefined, t)).json?.data?.balance;
const notes = async (t) => (await req('GET', '/api/escrow/wallet/pool/notes', undefined, t)).json?.data?.notes ?? [];
const ATTACKER_HEX = '41' + 'aa'.repeat(20);

try {
  await waitHealth();
  const suf = String(Date.now());
  const email = 'poolwd' + suf + '@example.com';
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  note('=== register + enroll TOTP (real API) ===');
  let r = await req('POST', '/api/auth/register', { email, password: pw });
  const userId0 = r.json?.data?.user?.id;
  // This stack requires email verification, so register returns no token.
  // Mark verified in DB then login (same fixture as escrow-terms inner).
  if (userId0) await prisma.user.update({ where: { id: userId0 }, data: { emailVerifiedAt: new Date() } });
  if (!r.json?.data?.accessToken) r = await req('POST', '/api/auth/login', { email, password: pw });
  const token = r.json?.data?.accessToken; const userId = r.json?.data?.user?.id;
  check('registered', !!token && !!userId, r.text);
  r = await req('POST', '/api/auth/2fa/enroll', { password: pw }, token);
  const secret = r.json?.data?.secret;
  check('totp enroll started', !!secret, r.text);
  r = await req('POST', '/api/auth/2fa/confirm', { code: totpCodeAt(secret, Math.floor(Date.now() / 1000)), password: pw }, token);
  check('totp enabled', r.status === 200, r.text);

  // Two 10 TRX pool entries each debit 10 + POOL_NETWORK_FEE_TRX (0.3) =
  // 10.3, so fund 30 TRX (was 20 before the explicit on-top network fee).
  note('=== fund 30 TRX balance (two 10 TRX notes @ 10.3 each incl. network fee) ===');
  r = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'TRON', asset: 'TRX' }, token);
  const userAddr = r.json?.data?.depositAddress;
  await prisma.escrowLedgerEntry.create({ data: { userId, entryType: 'DEPOSIT_CREDIT', account: 'user:' + userId + ':available', counterAccount: 'deposit:fixture-' + suf, amount: '30', asset: 'TRX', network: 'TRON', txRef: 'fixture', idempotencyKey: 'poolwd-preload-' + suf } });
  check('balance 30', (await balance(token)) === '30', await balance(token));

  let stubN = 0;
  const stubHash = (label) => { stubN++; const base = String(stubN).padStart(4, '0') + (label || ''); return ((base + suf + 'c'.repeat(64)).slice(0, 64).replace(/[^0-9a-f]/g, (m) => (m.charCodeAt(0) % 16).toString(16))); };
  const fundNote = async (key) => {
    writeFileSync('/data/createtransaction.json', JSON.stringify({ txID: stubHash('a1'), raw_data_hex: 'deadbeefcafebabe00112233445566778899aabbccddeeff' }));
    writeFileSync('/data/broadcasttransaction.json', JSON.stringify({ result: true, txid: stubHash('b2') }));
    const fr = await req('POST', '/api/escrow/wallet/pool/fund-from-balance', { network: 'TRON', asset: 'TRX', denomination: '10', idempotencyKey: key }, token);
    return fr;
  };
  const wd = (noteId, key, code) => req('POST', '/api/escrow/wallet/pool/withdraw',
    { network: 'TRON', asset: 'TRX', denomination: '10', noteIds: [noteId], toAddress: userAddr, idempotencyKey: key, ...(code ? { totpCode: code } : {}) }, token);

  note('=== fundFromBalance -> UNSPENT note N1 ===');
  r = await fundNote('poolwd-fund-' + suf + '-1');
  check('fund#1 UNSPENT note', r.status === 201 && r.json?.data?.note?.status === 'UNSPENT', r.text);
  const n1 = r.json?.data?.note?.id;

  if (MODE === 'vuln') {
    note('=== withdraw WITHOUT totp code (user has TOTP enabled) ===');
    r = await wd(n1, 'poolwd-key-' + suf + '-1');
    note('withdraw#1: ' + r.status + ' ' + r.text);
    const paid1 = await prisma.poolPayout.count({ where: { userId } });
    if (r.status === 201 && paid1 === 1) {
      note('VULNERABLE CONFIRMED: pool withdraw succeeded with no TOTP code (and no ban/caps enforcement)');
    } else { check('expected vulnerable no-code withdraw success', false, r.text); }
    // ban: already enforced by the authenticate middleware on HTTP routes;
    // the service-level check added by the fix is defense-in-depth (mirrors
    // escrow.requestWithdrawal). Assert middleware behavior stays intact.
    r = await fundNote('poolwd-fund-' + suf + '-2');
    const n2 = r.json?.data?.note?.id;
    await prisma.user.update({ where: { id: userId }, data: { isBanned: true } });
    r = await wd(n2, 'poolwd-key-' + suf + '-2');
    note('banned withdraw: ' + r.status + ' ' + r.text);
    check('banned withdraw blocked (authenticate middleware)', r.status === 403, r.text);
    check('no-code withdraw created payout pre-fix', (await prisma.poolPayout.count({ where: { userId } })) === 1);
  } else {
    note('=== withdraw without TOTP code must FAIL (step-up required) ===');
    r = await wd(n1, 'poolwd-key-' + suf + '-1');
    note('no-code: ' + r.status + ' ' + r.text);
    check('no-code withdraw refused', r.status === 400 && /totp|authenticator|code/i.test(r.text), r.text);
    let ns = await notes(token);
    check('note still UNSPENT after refused withdraw', ns.some((n) => n.id === n1), JSON.stringify(ns));
    check('no payout created', (await prisma.poolPayout.count({ where: { userId } })) === 0);

    note('=== withdraw with WRONG code must FAIL ===');
    r = await wd(n1, 'poolwd-key-' + suf + '-1', '000000');
    check('wrong-code withdraw refused', r.status === 400, r.text);

    note('=== withdraw with VALID code succeeds; tally updated; replay is duplicate-only ===');
    r = await wd(n1, 'poolwd-key-' + suf + '-1', await freshCode(userId, secret));
    check('valid-code withdraw 201', r.status === 201, r.text);
    const row1 = await prisma.poolNote.findUnique({ where: { id: n1 } });
    check('note spent', row1?.status === 'SPENT', row1?.status);
    const acct1 = await prisma.walletAccount.findUnique({ where: { userId } });
    check('daily tally booked (raw 10)', acct1?.dailyWithdrawn.toString() === '10', acct1?.dailyWithdrawn.toString());
    r = await wd(n1, 'poolwd-key-' + suf + '-1');
    check('same-key replay duplicate without code', r.json?.data?.duplicate === true, r.text);

    note('=== second note; BANNED user must fail even with valid code ===');
    r = await fundNote('poolwd-fund-' + suf + '-2');
    check('fund#2 UNSPENT note', r.status === 201 && r.json?.data?.note?.status === 'UNSPENT', r.text);
    const n2 = r.json?.data?.note?.id;
    await prisma.user.update({ where: { id: userId }, data: { isBanned: true } });
    r = await wd(n2, 'poolwd-key-' + suf + '-2', await freshCode(userId, secret));
    note('banned: ' + r.status + ' ' + r.text);
    check('banned withdraw refused 403', r.status === 403 && /banned/i.test(r.text), r.text);
    const row2 = await prisma.poolNote.findUnique({ where: { id: n2 } });
    check('banned attempt left note UNSPENT', row2?.status === 'UNSPENT', row2?.status);
    await prisma.user.update({ where: { id: userId }, data: { isBanned: false } });

    note('=== daily USD cap: tally near limit must fail; reset tally then succeeds ===');
    // Stored column is Decimal(36,18) USD (unscaled); code scales it.
    // 10 TRX @ $0.1 = $1, so $49,999.50 tally + $1 = $50,000.50 > $50,000 default cap.
    await prisma.walletAccount.update({ where: { userId }, data: { dailyUsdWindowStart: new Date(), dailyWithdrawnUsd: '49999.5' } });
    r = await wd(n2, 'poolwd-key-' + suf + '-2', await freshCode(userId, secret));
    note('over-cap: ' + r.status + ' ' + r.text);
    check('over-daily-cap withdraw refused', r.status === 400 && /USD|cap|limit/i.test(r.text), r.text);
    await prisma.walletAccount.update({ where: { userId }, data: { dailyUsdWindowStart: new Date(), dailyWithdrawnUsd: '0' } });
    r = await wd(n2, 'poolwd-key-' + suf + '-2', await freshCode(userId, secret));
    check('withdraw succeeds after tally reset', r.status === 201, r.text);
    const row2b = await prisma.poolNote.findUnique({ where: { id: n2 } });
    check('second note spent', row2b?.status === 'SPENT', row2b?.status);
  }
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary (MODE=' + MODE + ') ===');
console.log(FAILED === 0 ? 'ALL POOL-WITHDRAW GUARD CHECKS PASSED' : 'SOME POOL-WITHDRAW GUARD CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
