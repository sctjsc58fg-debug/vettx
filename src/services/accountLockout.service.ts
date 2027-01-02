import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { parseDurationMs } from '../utils/tokens.js';
import { AccountLockedError } from '../utils/errors.js';

/** 'login' = password attempts (keyed by canonical email so non-existent
 *  accounts are throttled identically, avoiding an enumeration oracle);
 *  'totp' = authenticator/recovery code attempts (keyed by user id). */
export type LockoutScope = 'login' | 'totp';

export interface LockoutPolicy {
  maxAttempts: number;
  windowMs: number;
  lockoutMs: number;
}

export interface LockoutState {
  failedCount: number;
  lockedUntil: Date | null;
}

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000;

/** Policy is derived from env at call time so tests can vary it. */
export function lockoutPolicy(): LockoutPolicy {
  const windowMs = parseDurationMs(env.ACCOUNT_LOCKOUT_WINDOW, DEFAULT_WINDOW_MS);
  const lockoutMs = parseDurationMs(env.ACCOUNT_LOCKOUT_DURATION, DEFAULT_LOCKOUT_MS);
  return {
    maxAttempts: env.ACCOUNT_LOCKOUT_MAX_ATTEMPTS,
    windowMs: windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS,
    lockoutMs: lockoutMs > 0 ? lockoutMs : DEFAULT_LOCKOUT_MS,
  };
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

/**
 * Login lockout key: the account key is scoped to the requesting client
 * (remote IP). An attacker guessing passwords from their own client can only
 * lock THAT client/account pair -- never the account globally -- so five wrong
 * passwords can no longer lock out the real user or an admin from elsewhere.
 * When no client identity is available (direct service calls / tests) the key
 * degrades to the canonical account key.
 */
export function loginLockoutKey(accountKey: string, clientKey?: string | null): string {
  const base = normalizeKey(accountKey);
  const client = (clientKey ?? '').trim().toLowerCase();
  return client ? base + '|client:' + client : base;
}

function secondsUntil(until: Date, now: Date): number {
  return Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));
}

/**
 * Durable, multi-instance-safe per-account lockout.
 *
 * Failure counter: consecutive failed attempts inside ACCOUNT_LOCKOUT_WINDOW.
 * Reaching ACCOUNT_LOCKOUT_MAX_ATTEMPTS locks the account for
 * ACCOUNT_LOCKOUT_DURATION. A successful attempt clears the row. While locked
 * ALL attempts are rejected (even with the correct password/code), so an
 * attacker cannot keep guessing; the lock expires on its own.
 *
 * Rows are serialized per (scope, accountKey) with a transaction-scoped
 * Postgres advisory lock so concurrent guesses cannot lose increments or
 * create duplicate rows.
 */
export class AccountLockoutService {
  lockedError(scope: LockoutScope, lockedUntil: Date, now = new Date()): AccountLockedError {
    const secs = secondsUntil(lockedUntil, now);
    const wait = secs > 60 ? `${Math.ceil(secs / 60)} minute(s)` : `${secs} second(s)`;
    const label = scope === 'login' ? 'login' : 'authenticator verification';
    return new AccountLockedError(
      `Too many failed ${label} attempts. This account is temporarily locked; try again in ${wait}.`,
      secs,
    );
  }

  /** Throws AccountLockedError (429 + Retry-After) while a lock is active. */
  async assertNotLocked(scope: LockoutScope, accountKey: string, now = new Date()): Promise<void> {
    const key = normalizeKey(accountKey);
    const row = await prisma.accountLockout.findUnique({
      where: { scope_accountKey: { scope, accountKey: key } },
    });
    if (row?.lockedUntil && row.lockedUntil.getTime() > now.getTime()) {
      throw this.lockedError(scope, row.lockedUntil, now);
    }
  }

  /**
   * Record a failed attempt. Returns the resulting state; if lockedUntil is
   * set the account is locked (caller should throw lockedError).
   */
  async recordFailure(scope: LockoutScope, accountKey: string, now = new Date()): Promise<LockoutState> {
    const key = normalizeKey(accountKey);
    const policy = lockoutPolicy();
    return prisma.$transaction(async (tx) => {
      // Serialize concurrent failures for this exact account (two-int form).
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${scope}), hashtext(${key}))) AS _lock`;
      const existing = await tx.accountLockout.findUnique({
        where: { scope_accountKey: { scope, accountKey: key } },
      });
      const nowMs = now.getTime();
      // A concurrent request already locked the account: never extend the lock
      // by hammering while locked.
      if (existing?.lockedUntil && existing.lockedUntil.getTime() > nowMs) {
        await tx.accountLockout.update({ where: { id: existing.id }, data: { lastFailedAt: now } });
        return { failedCount: existing.failedCount, lockedUntil: existing.lockedUntil };
      }
      const windowStartMs = nowMs - policy.windowMs;
      // An expired lock or an elapsed window starts a fresh count.
      const withinWindow = Boolean(
        existing && !existing.lockedUntil && existing.windowStartedAt.getTime() > windowStartMs,
      );
      const failedCount = withinWindow ? existing!.failedCount + 1 : 1;
      const windowStartedAt = withinWindow ? existing!.windowStartedAt : now;
      const lockedUntil = failedCount >= policy.maxAttempts ? new Date(nowMs + policy.lockoutMs) : null;
      await tx.accountLockout.upsert({
        where: { scope_accountKey: { scope, accountKey: key } },
        create: { scope, accountKey: key, failedCount, windowStartedAt, lockedUntil, lastFailedAt: now },
        update: { failedCount, windowStartedAt, lockedUntil, lastFailedAt: now },
      });
      return { failedCount, lockedUntil };
    });
  }

  /** Clear the counter on a successful attempt. */
  async clear(scope: LockoutScope, accountKey: string): Promise<void> {
    const key = normalizeKey(accountKey);
    await prisma.accountLockout.deleteMany({ where: { scope, accountKey: key } });
  }

  /** Remove expired/quiet rows (call from the token-prune job). */
  async pruneStale(now = new Date()): Promise<number> {
    const policy = lockoutPolicy();
    const before = new Date(now.getTime() - Math.max(policy.windowMs, policy.lockoutMs));
    const res = await prisma.accountLockout.deleteMany({
      where: {
        lastFailedAt: { lt: before },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
    });
    return res.count;
  }
}

export const accountLockout = new AccountLockoutService();
