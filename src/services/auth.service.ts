import { Role, Prisma } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import prisma from '../utils/prisma.js';
import { hashPassword, verifyPassword, getDummyPasswordHash, needsRehash } from '../utils/password.js';
import { generateSecureToken, hashToken, parseDurationMs } from '../utils/tokens.js';
import { sendPasswordResetEmail, sendEmailVerificationEmail } from '../utils/email.js';
import { generateTotpSecretBase32, encryptTotpSecret, decryptTotpSecret, verifyTotpCode, buildOtpAuthUrl, generateRecoveryCodes, recoveryCodeHashInput } from '../utils/totp.js';
import { isActivelyBanned } from '../middleware/auth.js';
import { ConflictError, UnauthorizedError, ValidationError, ForbiddenError, NotFoundError } from '../utils/errors.js';
import { env } from '../config/env.js';
import type { RegisterInput, LoginInput, ResetPasswordInput, VerifyTotpInput } from '../validators/auth.js';
import { accountLockout, loginLockoutKey } from './accountLockout.service.js';

type LoginRequestInput = LoginInput & { clientIp?: string; clientKey?: string };

/** Public (safe) user projection used by auth responses. */
const publicUserSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  displayName: true,
  avatarUrl: true,
  role: true,
  location: true,
  createdAt: true,
  emailVerifiedAt: true,
} satisfies Prisma.UserSelect;

export class AuthService {
  constructor(private app: FastifyInstance) {}

  async register(input: RegisterInput) {
    // Email uniqueness is enforced by the DB unique index; the pre-check just
    // gives a friendly message. Race-safe via P2002 handling in errorHandler.
    const existing = await prisma.user.findUnique({ where: { email: input.email } });
    if (existing) throw new ConflictError('Email already registered');

    const passwordHash = await hashPassword(input.password);
    const user = await prisma.user.create({
      data: {
        email: input.email,
        passwordHash,
        firstName: input.firstName,
        lastName: input.lastName,
        displayName: input.displayName ?? input.firstName ?? input.email.split('@')[0],
        role: Role.USER, // never trust client-supplied role (schema is .strict())
      },
      select: publicUserSelect,
    });

    // New accounts start unverified. Issue a 24h verification token (hashed at rest).
    const verificationToken = await this.issueEmailVerificationToken(user.id);
    await sendEmailVerificationEmail(user.email, verificationToken).catch(() => undefined);

    if (!env.EMAIL_VERIFICATION_REQUIRED) {
      const tokens = await this.issueTokens(user.id, user.email, user.role);
      return { user, ...tokens, emailVerified: false };
    }
    // No tokens until the mailbox is proven: keeps unverified accounts unusable.
    return { user, emailVerified: false };
  }

  /** Create a fresh 24h verification token, burning any previous ones. Returns the RAW token (email only). */
  async issueEmailVerificationToken(userId: string): Promise<string> {
    await prisma.emailVerificationToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });
    const token = generateSecureToken(32);
    await prisma.emailVerificationToken.create({
      data: { token: hashToken(token), userId, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
    });
    return token;
  }

  /** Confirm email via raw token from the verification link. Idempotent-ish: token burns on use. */
  async verifyEmail(rawToken: string) {
    const record = await prisma.emailVerificationToken.findFirst({
      where: { token: hashToken(rawToken), usedAt: null, expiresAt: { gt: new Date() } },
    });
    if (!record) throw new ValidationError('Invalid or expired verification token');

    await prisma.$transaction(async (tx) => {
      const consumed = await tx.emailVerificationToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (consumed.count === 0) throw new ValidationError('Invalid or expired verification token');
      await tx.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: new Date() },
      });
    });
    return { emailVerified: true };
  }

  /** Resend verification. Always returns the same message (no enumeration). */
  async resendVerification(email: string) {
    const user = await prisma.user.findFirst({ where: { email, deletedAt: null } });
    if (user && !user.emailVerifiedAt) {
      const token = await this.issueEmailVerificationToken(user.id);
      await sendEmailVerificationEmail(user.email, token).catch(() => undefined);
    }
    return { message: 'If the account needs verification, a new link has been sent' };
  }
  async login(input: LoginRequestInput) {
    // Lockout keyed by canonical email AND requesting client (IP). Nonexistent
    // emails are counted the same way so a locked response is never an
    // enumeration oracle. Scoping to the client means an attacker's five wrong
    // passwords only lock that attacker's client/account pair -- they can never
    // lock an admin's or another user's account for everyone (DoS fixed).
    const accountKey = input.email.trim().toLowerCase();
    const lockoutKey = loginLockoutKey(accountKey, input.clientIp ?? input.clientKey);
    await accountLockout.assertNotLocked('login', lockoutKey);

    const user = await prisma.user.findFirst({
      where: { email: input.email, deletedAt: null },
    });

    // Always run Argon2 verify (dummy hash when account missing) so response
    // timing does not reveal whether an email is registered.
    const hashToCheck = user?.passwordHash ?? (await getDummyPasswordHash());
    const passwordOk = await verifyPassword(hashToCheck, input.password).catch(() => false);
    if (!user || !passwordOk) {
      const state = await accountLockout.recordFailure('login', lockoutKey);
      if (state.lockedUntil) throw accountLockout.lockedError('login', state.lockedUntil);
      throw new UnauthorizedError('Invalid email or password');
    }
    // Correct password clears accumulated failures (only after verify, so a
    // locked account stays locked until the lock expires).
    await accountLockout.clear('login', lockoutKey);
    if (isActivelyBanned(user)) {
      throw new UnauthorizedError('Account is banned');
    }
    // Email-verification gate (after password/ban checks so timing/enumeration
    // stay uniform; message tells the user resend is available).
    if (env.EMAIL_VERIFICATION_REQUIRED && !user.emailVerifiedAt) {
      throw new ForbiddenError('Email not verified. Verify your email or request a new verification link.');
    }

    // Transparent hash upgrade when parameters/cost have been strengthened.
    if (needsRehash(user.passwordHash)) {
      const upgraded = await hashPassword(input.password);
      await prisma.user.update({ where: { id: user.id }, data: { passwordHash: upgraded } }).catch(() => undefined);
    }

    // Second factor: password alone never yields tokens when TOTP is enabled.
    // Return a short-lived (5m) challenge token instead; /2fa/verify exchanges
    // it (plus a TOTP/recovery code) for the real session.
    if (user.totpEnabledAt && user.totpSecretEnc) {
      const totpChallengeToken = this.app.jwt.sign(
        { sub: user.id, email: user.email, role: user.role, type: 'totp-challenge' } as never,
        { expiresIn: '5m' },
      );
      return { requiresTotp: true as const, totpChallengeToken };
    }

    const tokens = await this.issueTokens(user.id, user.email, user.role);
    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        displayName: user.displayName,
        role: user.role,
        emailVerified: Boolean(user.emailVerifiedAt),
      },
      ...tokens,
    };
  }

  /** Rotating refresh: old token is revoked and a new pair is issued atomically. */
  async refresh(refreshToken: string) {
    const hashed = hashToken(refreshToken);
    const stored = await prisma.refreshToken.findFirst({
      where: { token: hashed, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { user: { select: { id: true, email: true, role: true, deletedAt: true, isBanned: true, bannedUntil: true } } },
    });
    if (!stored || stored.user.deletedAt || isActivelyBanned(stored.user)) {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }

    // Revoke-first, then issue. updateMany with revokedAt:null guards reuse races.
    const revoked = await prisma.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count === 0) {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }
    return this.issueTokens(stored.user.id, stored.user.email, stored.user.role);
  }

  async logout(refreshToken: string) {
    const hashed = hashToken(refreshToken);
    await prisma.refreshToken.updateMany({
      where: { token: hashed, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { success: true };
  }

  async forgotPassword(email: string) {
    const user = await prisma.user.findFirst({ where: { email, deletedAt: null } });
    // Always return success to prevent email enumeration.
    if (!user) return { message: 'If the email exists, a reset link has been sent' };

    // Invalidate any outstanding reset tokens for this user first.
    await prisma.passwordResetToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() },
    });

    const token = generateSecureToken(32);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await prisma.passwordResetToken.create({
      data: { token: hashToken(token), userId: user.id, expiresAt },
    });

    await sendPasswordResetEmail(user.email, token);
    return { message: 'If the email exists, a reset link has been sent' };
  }

  async resetPassword(input: ResetPasswordInput) {
    const hashed = hashToken(input.token);
    const record = await prisma.passwordResetToken.findFirst({
      where: { token: hashed, usedAt: null, expiresAt: { gt: new Date() } },
    });
    if (!record) throw new ValidationError('Invalid or expired reset token');

    const passwordHash = await hashPassword(input.password);

    // Single transaction: new password, burn token, kill every refresh session.
    await prisma.$transaction(async (tx) => {
      const consumed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (consumed.count === 0) throw new ValidationError('Invalid or expired reset token');
      await tx.user.update({ where: { id: record.userId }, data: { passwordHash } });
      await tx.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    return { message: 'Password reset successfully' };
  }

  /* ---------------- Authenticator-app (TOTP) 2FA ----------------
   * Enrollment is two-phase: start (stores encrypted secret, totpEnabledAt
   * stays null) -> confirm with a live code (enables + issues recovery
   * codes once). Login with TOTP enabled returns a 5-minute challenge
   * token; verifyTotp exchanges challenge + code for a real session.
   * Every code path burns the matched step (replay defence) and every
   * state change revokes refresh sessions. */

  /** A stolen session token can otherwise enroll the ATTACKER's authenticator
   * (user has no TOTP yet, so there is no second factor to check). Requiring
   * the account password at BOTH start and confirm means a bare session
   * hijack is not enough to take over the second factor too. */
  private async assertPassword(user: { passwordHash: string }, password?: string): Promise<void> {
    if (!password) throw new ValidationError('Your account password is required for this security-sensitive action');
    const ok = await verifyPassword(user.passwordHash, password).catch(() => false);
    if (!ok) throw new UnauthorizedError('Invalid password');
  }
  async startTotpEnrollment(userId: string, password?: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new NotFoundError('User not found');
    await this.assertPassword(user, password);
    if (user.totpEnabledAt) throw new ConflictError('Authenticator app already enabled');
    const secret = generateTotpSecretBase32();
    await prisma.user.update({
      where: { id: userId },
      data: { totpSecretEnc: encryptTotpSecret(secret), totpEnabledAt: null, totpLastStep: null },
    });
    return {
      secret,
      otpauthUrl: buildOtpAuthUrl(secret, user.email),
      message: 'Add this secret (or scan the otpauth URL) in your authenticator app, then confirm with a 6-digit code.',
    };
  }

  async confirmTotpEnrollment(userId: string, code: string, password?: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new NotFoundError('User not found');
    await this.assertPassword(user, password);
    if (user.totpEnabledAt) throw new ConflictError('Authenticator app already enabled');
    if (!user.totpSecretEnc) throw new ValidationError('Start enrollment first (POST /2fa/enroll)');
    await accountLockout.assertNotLocked('totp', userId);
    const secret = decryptTotpSecret(user.totpSecretEnc);
    const check = verifyTotpCode(secret, code, user.totpLastStep);
    if (!check.matched || check.step === null) {
      const state = await accountLockout.recordFailure('totp', userId);
      if (state.lockedUntil) throw accountLockout.lockedError('totp', state.lockedUntil);
      throw new ValidationError('Invalid authenticator code');
    }

    const { raw, normalizedHashInput } = generateRecoveryCodes(10);
    await prisma.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: { id: userId, totpEnabledAt: null },
        data: { totpEnabledAt: new Date(), totpLastStep: check.step },
      });
      if (updated.count === 0) throw new ConflictError('Authenticator app already enabled');
      await tx.totpRecoveryCode.createMany({
        data: normalizedHashInput.map((h) => ({ codeHash: hashToken(recoveryCodeHashInput(h)), userId })),
      });
      // Enrollment changed the account's second factor: every live refresh
      // session dies now (the confirming device's access token expires
      // naturally; it must log in again with password + TOTP).
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
    await accountLockout.clear('totp', userId);
    // Raw recovery codes are returned exactly once, here.
    return { enabled: true, recoveryCodes: raw };
  }

  /** Record a failed TOTP/recovery attempt under the per-account lockout and
   *  always throw (lockout error once the threshold is reached, else 401). */
  private async rejectTotpFailure(userId: string, message = 'Invalid authenticator code'): Promise<never> {
    const state = await accountLockout.recordFailure('totp', userId);
    if (state.lockedUntil) throw accountLockout.lockedError('totp', state.lockedUntil);
    throw new UnauthorizedError(message);
  }

  /** Exchange challenge token + TOTP (or recovery) code for a real session. */
  async verifyTotpLogin(input: VerifyTotpInput) {
    let payload: { sub?: string; type?: string };
    try {
      payload = this.app.jwt.verify(input.totpChallengeToken) as { sub?: string; type?: string };
    } catch {
      throw new UnauthorizedError('Invalid or expired authenticator challenge');
    }
    if (!payload || payload.type !== 'totp-challenge' || !payload.sub) {
      throw new UnauthorizedError('Invalid or expired authenticator challenge');
    }
    const user = await prisma.user.findFirst({ where: { id: payload.sub, deletedAt: null } });
    if (!user || !user.totpEnabledAt || !user.totpSecretEnc || isActivelyBanned(user)) {
      throw new UnauthorizedError('Invalid or expired authenticator challenge');
    }
    if (env.EMAIL_VERIFICATION_REQUIRED && !user.emailVerifiedAt) {
      throw new ForbiddenError('Email not verified');
    }
    // Per-account TOTP lockout: rejected before any code is checked, even if
    // the code is valid, until the lock expires.
    await accountLockout.assertNotLocked('totp', user.id);

    const code = input.code.trim();
    // Recovery code path (contains '-' or is longer than a TOTP code).
    if (/^[0-9a-fA-F-]{8,}$/.test(code) && code.includes('-')) {
      if (!(await this.consumeRecoveryCode(user.id, code))) return this.rejectTotpFailure(user.id);
      await accountLockout.clear('totp', user.id);
      return this.issueTokens(user.id, user.email, user.role);
    }

    const secret = decryptTotpSecret(user.totpSecretEnc);
    const check = verifyTotpCode(secret, code, user.totpLastStep);
    if (!check.matched || check.step === null) return this.rejectTotpFailure(user.id);
    const updated = await prisma.user.updateMany({
      where: { id: user.id, totpLastStep: user.totpLastStep },
      data: { totpLastStep: check.step },
    });
    // A replay of an already-burned code is rejected without counting it as a
    // brute-force attempt (double-submit must not lock the legitimate user).
    if (updated.count === 0) throw new UnauthorizedError('Code already used — request a new code');
    await accountLockout.clear('totp', user.id);
    return this.issueTokens(user.id, user.email, user.role);
  }

  /** Disable 2FA (requires password + a fresh TOTP/recovery code). Revokes sessions. */
  async disableTotp(userId: string, password: string, code: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new NotFoundError('User not found');
    const passwordOk = await verifyPassword(user.passwordHash, password).catch(() => false);
    if (!passwordOk) throw new UnauthorizedError('Invalid password');
    if (!user.totpEnabledAt || !user.totpSecretEnc) throw new ValidationError('Authenticator app is not enabled');
    await accountLockout.assertNotLocked('totp', userId);

    const consumed = await this.consumeTotpOrRecoveryCode(user, code);
    if (!consumed) return this.rejectTotpFailure(userId);

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null },
      });
      await tx.totpRecoveryCode.deleteMany({ where: { userId } });
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    await accountLockout.clear('totp', userId);
    return { enabled: false };
  }

  /** Regenerate recovery codes (requires password + fresh code). Old codes die immediately. */
  async regenerateRecoveryCodes(userId: string, password: string, code: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new NotFoundError('User not found');
    const passwordOk = await verifyPassword(user.passwordHash, password).catch(() => false);
    if (!passwordOk) throw new UnauthorizedError('Invalid password');
    if (!user.totpEnabledAt || !user.totpSecretEnc) throw new ValidationError('Authenticator app is not enabled');
    await accountLockout.assertNotLocked('totp', userId);
    if (!(await this.consumeTotpOrRecoveryCode(user, code))) return this.rejectTotpFailure(userId);
    await accountLockout.clear('totp', userId);

    const { raw, normalizedHashInput } = generateRecoveryCodes(10);
    await prisma.$transaction(async (tx) => {
      await tx.totpRecoveryCode.deleteMany({ where: { userId } });
      await tx.totpRecoveryCode.createMany({
        data: normalizedHashInput.map((h) => ({ codeHash: hashToken(recoveryCodeHashInput(h)), userId })),
      });
    });
    return { recoveryCodes: raw };
  }

  /** Shared: verify a TOTP code (burns the step) or burn a recovery code. */
  private async consumeTotpOrRecoveryCode(
    user: { id: string; totpSecretEnc: string | null; totpLastStep: bigint | null },
    code: string,
  ): Promise<boolean> {
    const trimmed = code.trim();
    if (trimmed.includes('-') && /^[0-9a-fA-F-]{8,}$/.test(trimmed)) {
      return this.consumeRecoveryCode(user.id, trimmed);
    }
    if (!user.totpSecretEnc) return false;
    const secret = decryptTotpSecret(user.totpSecretEnc);
    const check = verifyTotpCode(secret, trimmed, user.totpLastStep);
    if (!check.matched || check.step === null) return false;
    const updated = await prisma.user.updateMany({
      where: { id: user.id, totpLastStep: user.totpLastStep },
      data: { totpLastStep: check.step },
    });
    return updated.count > 0;
  }

  /** Burn a single-use recovery code atomically; false when unknown or already used. */
  private async consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
    const hashed = hashToken(recoveryCodeHashInput(code.trim()));
    const record = await prisma.totpRecoveryCode.findFirst({
      where: { codeHash: hashed, userId, usedAt: null },
    });
    if (!record) return false;
    const consumed = await prisma.totpRecoveryCode.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    return consumed.count > 0;
  }

  async getTwoFactorStatus(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { totpEnabledAt: true, emailVerifiedAt: true },
    });
    if (!user) throw new NotFoundError('User not found');
    return { totpEnabled: Boolean(user.totpEnabledAt), emailVerified: Boolean(user.emailVerifiedAt) };
  }
  /** Delete expired/revoked refresh & reset tokens (call from a cron / worker). */
  async pruneExpiredTokens(now = new Date()): Promise<{ refreshDeleted: number; resetDeleted: number }> {
    const [refreshDeleted, resetDeleted] = await prisma.$transaction([
      prisma.refreshToken.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { revokedAt: { not: null } }] } }),
      prisma.passwordResetToken.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { usedAt: { not: null } }] } }),
    ]);
    await accountLockout.pruneStale(now).catch(() => undefined);
    return { refreshDeleted: refreshDeleted.count, resetDeleted: resetDeleted.count };
  }

  private async issueTokens(userId: string, email: string, role: Role) {
    const accessToken = this.app.jwt.sign(
      { sub: userId, email, role, type: 'access' },
      { expiresIn: env.JWT_ACCESS_EXPIRES_IN, algorithm: 'HS256' },
    );

    const refreshTokenRaw = generateSecureToken(48);
    const ttlMs = parseDurationMs(env.JWT_REFRESH_EXPIRES_IN, 7 * 24 * 60 * 60 * 1000);
    await prisma.refreshToken.create({
      data: { token: hashToken(refreshTokenRaw), userId, expiresAt: new Date(Date.now() + ttlMs) },
    });

    return { accessToken, refreshToken: refreshTokenRaw, expiresIn: env.JWT_ACCESS_EXPIRES_IN };
  }
}
