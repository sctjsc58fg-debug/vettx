// Per-account lockout for password login and TOTP verification (the auth
// routes were only throttled per IP).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const src = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const env = src('src/config/env.ts');
const errors = src('src/utils/errors.ts');
const errorHandler = src('src/middleware/errorHandler.ts');
const auth = src('src/services/auth.service.ts');
const lockout = src('src/services/accountLockout.service.ts');
const schema = src('prisma/schema.prisma');
const migration = src('prisma/migrations/20270101010000_account_lockout/migration.sql');

test('env exposes per-account lockout policy with safe defaults', () => {
  assert.match(env, /ACCOUNT_LOCKOUT_MAX_ATTEMPTS: z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.max\(100\)\.default\(5\)/);
  assert.match(env, /ACCOUNT_LOCKOUT_WINDOW: duration\.default\('15m'\)/);
  assert.match(env, /ACCOUNT_LOCKOUT_DURATION: duration\.default\('15m'\)/);
});

test('lockout service is durable, atomic and time-bounded', () => {
  assert.ok(lockout.includes("export type LockoutScope = 'login' | 'totp'"));
  assert.ok(lockout.includes('export function lockoutPolicy()'), 'policy derived from env');
  assert.ok(lockout.includes('parseDurationMs(env.ACCOUNT_LOCKOUT_WINDOW'), 'window parsed');
  assert.ok(lockout.includes('parseDurationMs(env.ACCOUNT_LOCKOUT_DURATION'), 'lockout duration parsed');
  assert.ok(lockout.includes('pg_advisory_xact_lock(hashtext('), 'concurrent failures serialized per account');
  assert.ok(lockout.includes('hashtext(' + '$' + '{scope}), hashtext(' + '$' + '{key})'), 'advisory lock keyed by scope + account');
  assert.ok(lockout.includes('tx.accountLockout.upsert('), 'counter upserted in tx');
  assert.ok(lockout.includes('existing.lockedUntil.getTime() > nowMs'), 'active lock detected');
  // Hammering a locked account must not extend the lock.
  const activeIdx = lockout.indexOf('existing.lockedUntil.getTime() > nowMs');
  const extendIdx = lockout.indexOf('lastFailedAt: now');
  assert.ok(activeIdx > 0 && extendIdx > activeIdx, 'locked branch only touches lastFailedAt');
  assert.ok(lockout.includes('existing && !existing.lockedUntil && existing.windowStartedAt.getTime() > windowStartMs'), 'elapsed window OR expired lock resets count');
  assert.ok(lockout.includes('failedCount >= policy.maxAttempts ? new Date(nowMs + policy.lockoutMs) : null'), 'lock set at threshold');
  assert.ok(lockout.includes('if (row?.lockedUntil && row.lockedUntil.getTime() > now.getTime())'), 'assertNotLocked only throws inside active lock');
  assert.ok(lockout.includes('prisma.accountLockout.deleteMany('), 'success clear deletes the row');
  assert.ok(lockout.includes('pruneStale'), 'stale rows can be pruned');
});

test('login enforces per-account lockout keyed by canonical email + requesting client', () => {
  assert.ok(auth.includes("const accountKey = input.email.trim().toLowerCase();"), 'email canonicalized for the key');
  assert.ok(auth.includes("const lockoutKey = loginLockoutKey(accountKey, input.clientIp ?? input.clientKey);"), 'key scoped to account + client (IP)');
  assert.ok(lockout.includes('export function loginLockoutKey'), 'client-scoped key helper exported');
  assert.ok(lockout.includes("base + '|client:' + client"), 'client identity part of the lockout key');
  assert.ok(src('src/controllers/auth.controller.ts').includes('clientIp: request.ip'), 'controller passes the requesting client IP');
  assert.ok(auth.includes("await accountLockout.assertNotLocked('login', lockoutKey);"), 'checked before password verify');
  assert.ok(auth.includes("const state = await accountLockout.recordFailure('login', lockoutKey);"), 'bad password counted');
  assert.ok(auth.includes("if (state.lockedUntil) throw accountLockout.lockedError('login', state.lockedUntil);"), 'threshold throws lockout');
  assert.ok(auth.includes("await accountLockout.clear('login', lockoutKey);"), 'success clears failures');
  // Ordering: lockout check before user lookup/Argon2; clear only after passwordOk.
  const assertIdx = auth.indexOf("accountLockout.assertNotLocked('login', lockoutKey)");
  const findIdx = auth.indexOf('const user = await prisma.user.findFirst', assertIdx);
  const verifyIdx = auth.indexOf('const passwordOk = await verifyPassword', findIdx);
  const recordIdx = auth.indexOf("accountLockout.recordFailure('login', lockoutKey)", verifyIdx);
  const clearIdx = auth.indexOf("accountLockout.clear('login', lockoutKey)", recordIdx);
  assert.ok(assertIdx > 0 && findIdx > assertIdx && verifyIdx > findIdx && recordIdx > verifyIdx && clearIdx > recordIdx, 'login lockout ordering is check -> verify -> record/clear');
  // Nonexistent accounts go through the same failure path (no enumeration oracle).
  assert.ok(auth.includes('if (!user || !passwordOk) {'), 'missing user counted like bad password');
});

test('TOTP login is locked per account and clears on success', () => {
  assert.ok(auth.includes('private async rejectTotpFailure(userId: string'), 'shared failure helper');
  assert.ok(auth.includes("const state = await accountLockout.recordFailure('totp', userId);"), 'TOTP failure counted');
  assert.ok(auth.includes("if (state.lockedUntil) throw accountLockout.lockedError('totp', state.lockedUntil);"), 'threshold throws lockout');
  assert.ok(auth.includes("await accountLockout.assertNotLocked('totp', user.id);"), 'verifyTotpLogin checks lockout');
  // Checked before any code verification.
  const checkIdx = auth.indexOf("accountLockout.assertNotLocked('totp', user.id)");
  const verifyTxnIdx = auth.indexOf('async verifyTotpLogin(');
  const totpVerifyIdx = auth.indexOf('verifyTotpCode(secret, code, user.totpLastStep)', verifyTxnIdx);
  assert.ok(checkIdx > verifyTxnIdx && checkIdx < totpVerifyIdx, 'TOTP lockout checked before code verify');
  // Recovery-code failures and TOTP failures both route through the counter.
  const verifyBlock = auth.slice(verifyTxnIdx, auth.indexOf('async disableTotp(', verifyTxnIdx));
  assert.ok((verifyBlock.match(/rejectTotpFailure\(user\.id\)/g) || []).length >= 2, 'invalid TOTP and recovery codes counted');
  assert.ok(verifyBlock.includes("await accountLockout.clear('totp', user.id);"), 'TOTP success clears failures');
  assert.ok(verifyBlock.includes("if (updated.count === 0) throw new UnauthorizedError('Code already used"), 'replay guard does not count as a failure');
});

test('2FA confirm/disable/regenerate share the TOTP lockout', () => {
  const block = auth.slice(auth.indexOf('async confirmTotpEnrollment('), auth.indexOf('async verifyTotpLogin('));
  assert.ok(block.includes("accountLockout.assertNotLocked('totp', userId)"), 'confirm checks lockout');
  assert.ok(block.includes("accountLockout.recordFailure('totp', userId)"), 'confirm counts failures');
  assert.ok(block.includes("accountLockout.clear('totp', userId)"), 'confirm success clears');
  const disableIdx = auth.indexOf('async disableTotp(');
  const disableBlock = auth.slice(disableIdx, auth.indexOf('async regenerateRecoveryCodes(', disableIdx));
  assert.ok(disableBlock.includes("accountLockout.assertNotLocked('totp', userId)"), 'disable checks lockout');
  assert.ok(disableBlock.includes('rejectTotpFailure(userId)'), 'disable counts wrong code');
  assert.ok(disableBlock.includes("accountLockout.clear('totp', userId)"), 'disable success clears');
  const regenIdx = auth.indexOf('async regenerateRecoveryCodes(');
  const regenBlock = auth.slice(regenIdx, auth.indexOf('private async consumeTotpOrRecoveryCode(', regenIdx));
  assert.ok(regenBlock.includes("accountLockout.assertNotLocked('totp', userId)"), 'regenerate checks lockout');
  assert.ok(regenBlock.includes('rejectTotpFailure(userId)'), 'regenerate counts wrong code');
  assert.ok(regenBlock.includes("accountLockout.clear('totp', userId)"), 'regenerate success clears');
});

test('lockout error is a 429 ACCOUNT_LOCKED with Retry-After', () => {
  assert.match(errors, /class AccountLockedError extends AppError/);
  assert.match(errors, /super\(429, message, 'ACCOUNT_LOCKED', \{ retryAfterSeconds \}\)/);
  assert.ok(errorHandler.includes("reply.header('Retry-After', String(Math.ceil(retryAfter)))"), 'errorHandler sets Retry-After');
});

test('schema + migration persist lockout state with a unique (scope, accountKey)', () => {
  assert.match(schema, /model AccountLockout \{/);
  assert.match(schema, /@@unique\(\[scope, accountKey\]\)/);
  assert.match(schema, /lockedUntil\s+DateTime\?/);
  assert.ok(migration.includes('CREATE TABLE "AccountLockout"'));
  assert.ok(migration.includes('CREATE UNIQUE INDEX "AccountLockout_scope_accountKey_key" ON "AccountLockout"("scope", "accountKey")'));
});

test('behavioral lockout test and isolated-schema runner exist', () => {
  assert.ok(existsSync(new URL('./account-lockout-inner.ts', import.meta.url)));
  const runner = readFileSync(new URL('./run-account-lockout.sh', import.meta.url), 'utf8');
  assert.ok(runner.includes('account_lockout_test'));
  assert.ok(runner.includes('DROP SCHEMA IF EXISTS account_lockout_test CASCADE'));
  assert.ok(runner.includes('npx tsx tests/account-lockout-inner.ts'));
});
