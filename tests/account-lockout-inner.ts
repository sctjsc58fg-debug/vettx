/**
 * Behavioral checks for per-account login/TOTP lockout. Runs against an
 * ISOLATED Postgres schema:
 *   docker compose --profile dev run --rm --no-deps -T dev sh tests/run-account-lockout.sh
 */
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import prisma from '../src/utils/prisma.js';
import { env } from '../src/config/env.js';
import { AuthService } from '../src/services/auth.service.js';
import { AccountLockedError, UnauthorizedError } from '../src/utils/errors.js';
import { accountLockout, lockoutPolicy } from '../src/services/accountLockout.service.js';
import { hashPassword } from '../src/utils/password.js';
import { encryptTotpSecret, generateTotpSecretBase32, totpCodeAt } from '../src/utils/totp.js';

let passed = 0;
function assert(cond: any, msg: string) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); passed++; }
async function expectLocked(fn: () => Promise<any>, label: string): Promise<AccountLockedError> {
  try { await fn(); } catch (e: any) {
    assert(e instanceof AccountLockedError, label + ': expected AccountLockedError, got ' + (e?.constructor?.name || typeof e) + ' :: ' + String(e?.message || e));
    assert(e.statusCode === 429 && e.code === 'ACCOUNT_LOCKED', label + ': 429 ACCOUNT_LOCKED');
    assert(typeof e.retryAfterSeconds === 'number' && e.retryAfterSeconds > 0, label + ': retryAfterSeconds positive');
    return e;
  }
  throw new Error('ASSERT FAILED: ' + label + ': expected lockout rejection but succeeded');
}
async function expectUnauthorized(fn: () => Promise<any>, label: string): Promise<void> {
  try { await fn(); } catch (e: any) {
    assert(e instanceof UnauthorizedError, label + ': expected UnauthorizedError, got ' + String(e?.message || e));
    assert(e.statusCode === 401, label + ': 401');
    return;
  }
  throw new Error('ASSERT FAILED: ' + label + ': expected 401 but succeeded');
}
const nowSec = () => Math.floor(Date.now() / 1000);
const wrongTotp = '000000';

async function main() {
  const policy = lockoutPolicy();
  assert(policy.maxAttempts >= 1 && policy.windowMs > 0 && policy.lockoutMs > 0, 'policy loaded from env');
  const app = Fastify();
  await app.register(fastifyJwt, { secret: env.JWT_ACCESS_SECRET });
  const auth = new AuthService(app as any);

  const suf = String(Date.now());
  const pw = 'Str0ngPassw0rd!' + suf;
  const pwHash = await hashPassword(pw);
  const mkUser = (tag: string, extra: any = {}) => prisma.user.create({
    data: { email: 'lockout-' + tag + '-' + suf + '@test.local', passwordHash: pwHash, emailVerifiedAt: new Date(), ...extra },
  });

  // ---------- 1. login lockout: threshold, locked rejects correct password, per-account isolation ----------
  const userA = await mkUser('a');
  for (let i = 1; i < policy.maxAttempts; i++) {
    await expectUnauthorized(() => auth.login({ email: userA.email, password: 'WrongPassword!' }), 'login wrong #' + i);
    const row = await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: userA.email } } });
    assert(row?.failedCount === i && row.lockedUntil === null, 'login failure ' + i + ' counted, not yet locked');
  }
  await expectLocked(() => auth.login({ email: userA.email, password: 'WrongPassword!' }), 'login failure reaches threshold');
  const lockedA = await prisma.accountLockout.findUniqueOrThrow({ where: { scope_accountKey: { scope: 'login', accountKey: userA.email } } });
  assert(lockedA.failedCount === policy.maxAttempts && !!lockedA.lockedUntil, 'lock row persisted with lockedUntil');
  assert(lockedA.lockedUntil!.getTime() > Date.now(), 'lockedUntil is in the future');
  const refreshBefore = await prisma.refreshToken.count({ where: { userId: userA.id } });
  await expectLocked(() => auth.login({ email: userA.email, password: pw }), 'correct password rejected while locked');
  assert((await prisma.refreshToken.count({ where: { userId: userA.id } })) === refreshBefore, 'locked login issued no refresh token');
  // A different account is unaffected by A's lockout.
  const userB = await mkUser('b');
  const okB = await auth.login({ email: userB.email, password: pw });
  assert(Boolean(okB.accessToken && okB.refreshToken), 'other account can still log in');
  assert(!(await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: userB.email } } })), 'other account has no failure row');

  // ---------- 1b. attacker client cannot lock the account for other clients ----------
  const victim = await mkUser('victim');
  for (let i = 1; i < policy.maxAttempts; i++) {
    await expectUnauthorized(() => auth.login({ email: victim.email, password: 'WrongPassword!', clientIp: '203.0.113.7' }), 'attacker wrong #' + i);
  }
  await expectLocked(() => auth.login({ email: victim.email, password: 'WrongPassword!', clientIp: '203.0.113.7' }), 'attacker client reaches threshold');
  await expectLocked(() => auth.login({ email: victim.email, password: pw, clientIp: '203.0.113.7' }), 'attacker client rejected while locked');
  const victimOk = await auth.login({ email: victim.email, password: pw, clientIp: '198.51.100.9' });
  assert(Boolean(victimOk.accessToken && victimOk.refreshToken), 'another client can still log in to the account (no global account lock)');
  const victimRow = await prisma.accountLockout.findUniqueOrThrow({ where: { scope_accountKey: { scope: 'login', accountKey: victim.email + '|client:203.0.113.7' } } });
  assert(!!victimRow.lockedUntil && victimRow.lockedUntil.getTime() > Date.now(), 'lock row is scoped to attacker client');
  assert(!(await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: victim.email } } })), 'no global account-key lock row created');

  // ---------- 2. lockout expires on its own; success clears the row ----------
  await prisma.accountLockout.update({ where: { id: lockedA.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
  const okA = await auth.login({ email: userA.email, password: pw });
  assert(Boolean(okA.accessToken), 'login succeeds once lock expired');
  assert(!(await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: userA.email } } })), 'successful login clears lockout row');

  // ---------- 3. success resets the consecutive failure counter ----------
  const userC = await mkUser('c');
  await expectUnauthorized(() => auth.login({ email: userC.email, password: 'WrongPassword!' }), 'c wrong #1');
  await expectUnauthorized(() => auth.login({ email: userC.email, password: 'WrongPassword!' }), 'c wrong #2');
  await auth.login({ email: userC.email, password: pw });
  for (let i = 1; i < policy.maxAttempts; i++) {
    await expectUnauthorized(() => auth.login({ email: userC.email, password: 'WrongPassword!' }), 'c post-reset wrong #' + i);
    const row = await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: userC.email } } });
    assert(row?.failedCount === i && row.lockedUntil === null, 'post-reset counter starts from 1 at failure ' + i);
  }
  await expectLocked(() => auth.login({ email: userC.email, password: 'WrongPassword!' }), 'post-reset threshold locks');

  // ---------- 4. nonexistent emails lock identically (no enumeration oracle) ----------
  const ghost = 'ghost-' + suf + '@test.local';
  for (let i = 1; i < policy.maxAttempts; i++) {
    await expectUnauthorized(() => auth.login({ email: ghost, password: 'WrongPassword!' }), 'ghost wrong #' + i);
  }
  const ghostErr = await expectLocked(() => auth.login({ email: ghost, password: 'WrongPassword!' }), 'ghost reaches threshold');
  const ghostRow = await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: ghost } } });
  assert(!!ghostRow?.lockedUntil, 'nonexistent email has the same lockout row');
  assert(ghostErr.code === 'ACCOUNT_LOCKED', 'nonexistent email gets the same lockout code');

  // ---------- 5. TOTP login lockout ----------
  const totpSecret = generateTotpSecretBase32();
  const totpUser = await mkUser('totp', {
    totpSecretEnc: encryptTotpSecret(totpSecret),
    totpEnabledAt: new Date(),
    totpLastStep: null,
  });
  const challenge = await auth.login({ email: totpUser.email, password: pw });
  assert((challenge as any).requiresTotp === true && !!(challenge as any).totpChallengeToken, 'totp user gets challenge');
  const token = (challenge as any).totpChallengeToken as string;
  for (let i = 1; i < policy.maxAttempts; i++) {
    await expectUnauthorized(() => auth.verifyTotpLogin({ totpChallengeToken: token, code: wrongTotp }), 'totp wrong #' + i);
    const row = await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'totp', accountKey: totpUser.id } } });
    assert(row?.failedCount === i && row.lockedUntil === null, 'totp failure ' + i + ' counted, not yet locked');
  }
  await expectLocked(() => auth.verifyTotpLogin({ totpChallengeToken: token, code: wrongTotp }), 'totp reaches threshold');
  const totpRow = await prisma.accountLockout.findUniqueOrThrow({ where: { scope_accountKey: { scope: 'totp', accountKey: totpUser.id } } });
  assert(!!totpRow.lockedUntil && totpRow.lockedUntil.getTime() > Date.now(), 'totp lock persisted');
  const goodCode = totpCodeAt(totpSecret, nowSec());
  const totpRefreshBefore = await prisma.refreshToken.count({ where: { userId: totpUser.id } });
  await expectLocked(() => auth.verifyTotpLogin({ totpChallengeToken: token, code: goodCode }), 'valid TOTP rejected while locked');
  assert((await prisma.refreshToken.count({ where: { userId: totpUser.id } })) === totpRefreshBefore, 'locked TOTP issued no token');
  // Expire the lock: a valid code now succeeds and clears the counter.
  await prisma.accountLockout.update({ where: { id: totpRow.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
  const totpOk = await auth.verifyTotpLogin({ totpChallengeToken: token, code: goodCode });
  assert(Boolean(totpOk.accessToken && totpOk.refreshToken), 'valid TOTP succeeds after lock expiry');
  assert(!(await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'totp', accountKey: totpUser.id } } })), 'successful TOTP clears lockout row');
  // Login password failures are a separate scope from TOTP failures.
  const totpLoginC = await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: totpUser.email } } });
  assert(totpLoginC === null, 'TOTP failures do not touch the login counter');

  // ---------- 6. TOTP success resets failures too ----------
  const totpUser2 = await mkUser('totp2', {
    totpSecretEnc: encryptTotpSecret(totpSecret),
    totpEnabledAt: new Date(),
    totpLastStep: null,
  });
  const challenge2 = (await auth.login({ email: totpUser2.email, password: pw })) as any;
  await expectUnauthorized(() => auth.verifyTotpLogin({ totpChallengeToken: challenge2.totpChallengeToken, code: wrongTotp }), 'totp2 wrong #1');
  const code2 = totpCodeAt(totpSecret, nowSec());
  assert(Boolean((await auth.verifyTotpLogin({ totpChallengeToken: challenge2.totpChallengeToken, code: code2 })).accessToken), 'totp2 succeeds before threshold');
  assert(!(await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'totp', accountKey: totpUser2.id } } })), 'TOTP success clears prior failures');

  // ---------- 7. disable 2FA shares the TOTP lockout ----------
  const totpUser3 = await mkUser('totp3', {
    totpSecretEnc: encryptTotpSecret(totpSecret),
    totpEnabledAt: new Date(),
    totpLastStep: null,
  });
  for (let i = 1; i < policy.maxAttempts; i++) {
    await expectUnauthorized(() => auth.disableTotp(totpUser3.id, pw, wrongTotp), 'disable wrong #' + i);
  }
  await expectLocked(() => auth.disableTotp(totpUser3.id, pw, wrongTotp), 'disable reaches threshold');
  await expectLocked(() => auth.disableTotp(totpUser3.id, pw, totpCodeAt(totpSecret, nowSec())), 'valid TOTP cannot disable while locked');
  assert((await prisma.user.findUniqueOrThrow({ where: { id: totpUser3.id } })).totpEnabledAt !== null, 'locked disable leaves TOTP enabled');

  // ---------- 8. deterministic window/expiry/concurrency at the service level ----------
  const t0 = new Date('2027-01-01T00:00:00.000Z');
  const key = 'service-' + suf;
  assert((await accountLockout.recordFailure('login', key, t0)).failedCount === 1, 'service count 1');
  assert((await accountLockout.recordFailure('login', key, new Date(t0.getTime() + 60_000))).failedCount === 2, 'service count 2 within window');
  const afterWindow = await accountLockout.recordFailure('login', key, new Date(t0.getTime() + policy.windowMs + 60_000));
  assert(afterWindow.failedCount === 1 && afterWindow.lockedUntil === null, 'elapsed window resets the count');
  await accountLockout.clear('login', key);
  assert(!(await prisma.accountLockout.findUnique({ where: { scope_accountKey: { scope: 'login', accountKey: key } } })), 'clear deletes row');

  // Advisory lock prevents lost increments under concurrent guesses.
  const ckey = 'concurrent-' + suf;
  const results = await Promise.all(Array.from({ length: policy.maxAttempts }, () => accountLockout.recordFailure('login', ckey, t0)));
  const cRow = await prisma.accountLockout.findUniqueOrThrow({ where: { scope_accountKey: { scope: 'login', accountKey: ckey } } });
  assert(cRow.failedCount === policy.maxAttempts, 'concurrent failures all counted (no lost increments)');
  assert(cRow.lockedUntil?.getTime() === t0.getTime() + policy.lockoutMs, 'concurrent failures lock exactly once');
  assert(results.every((r) => r.lockedUntil === null || r.failedCount === policy.maxAttempts), 'concurrent results consistent');

  // While locked, assertNotLocked throws with the remaining time; after expiry it passes.
  const lockedAt = new Date(t0.getTime() + policy.lockoutMs);
  try { await accountLockout.assertNotLocked('login', ckey, new Date(lockedAt.getTime() - 1000)); assert(false, 'expected lock error'); }
  catch (e: any) { assert(e instanceof AccountLockedError && e.retryAfterSeconds <= 2, 'assertNotLocked throws inside lock with retryAfter'); }
  await accountLockout.assertNotLocked('login', ckey, new Date(lockedAt.getTime() + 1));
  // A failure after expiry restarts the count at 1 (does not extend the old lock).
  const afterLock = await accountLockout.recordFailure('login', ckey, new Date(lockedAt.getTime() + 1000));
  assert(afterLock.failedCount === 1 && afterLock.lockedUntil === null, 'post-lock failure starts a fresh count');

  // ---------- 9. error handler sets Retry-After for AccountLockedError ----------
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  const headers: Record<string, string> = {};
  let sent: any = null;
  const fakeReply: any = {
    header: (k: string, v: string) => { headers[k.toLowerCase()] = v; return fakeReply; },
    status: (s: number) => { if (!sent) sent = { status: s }; return fakeReply; },
    send: (b: any) => { if (sent) Object.assign(sent, { body: b }); return fakeReply; },
  };
  errorHandler(new AccountLockedError('locked test', 42), {} as any, fakeReply);
  assert(headers['retry-after'] === '42', 'Retry-After header mirrors retryAfterSeconds');
  assert(sent?.status === 429 && sent?.body?.error?.code === 'ACCOUNT_LOCKED', 'error body carries ACCOUNT_LOCKED');

  await app.close();
  console.log('ALL ACCOUNT-LOCKOUT CHECKS PASSED (' + passed + ' assertions)');
}

try {
  await main();
} catch (e: any) {
  console.error('FAILED:', e?.stack || e);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
