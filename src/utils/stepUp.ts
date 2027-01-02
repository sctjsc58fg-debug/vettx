import { ConflictError, ValidationError } from './errors.js';
import { decryptTotpSecret, verifyTotpCode } from './totp.js';

/**
 * TOTP step-up helpers shared by escrow, pool and admin services.
 * Verification never consumes a code by itself: callers consume AFTER all
 * business checks pass inside the same transaction (anti-replay via
 * user.totpLastStep optimistic update).
 */
export interface StepUpResult {
  lastStep: bigint | null;
  step: bigint | null;
}

/** Verify a fresh code WITHOUT consuming it. Required when `required` is true OR the user has TOTP enabled. */
export async function assertStepUpTx(tx: any, userId: string, code: any, required: any, message: any): Promise<StepUpResult> {
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { totpEnabledAt: true, totpSecretEnc: true, totpLastStep: true },
  });
  const must = required || Boolean(user.totpEnabledAt);
  if (!must)
    return { lastStep: user.totpLastStep, step: null };
  if (!user.totpEnabledAt || !user.totpSecretEnc)
    throw new ValidationError('Authenticator app (TOTP) must be enabled before this action - enable two-factor authentication in your account settings');
  if (!code)
    throw new ValidationError(message + ': a fresh authenticator code is required');
  const match = verifyTotpCode(decryptTotpSecret(user.totpSecretEnc), code, user.totpLastStep);
  if (!match.matched || match.step === null)
    throw new ValidationError(message + ': invalid or previously used authenticator code');
  return { lastStep: user.totpLastStep, step: match.step };
}

/** Consume a verified step-up code atomically inside the caller's transaction (anti-replay). */
export async function consumeStepUpTx(tx: any, userId: string, totp: StepUpResult): Promise<void> {
  if (totp.step === null)
    return;
  const consumed = await tx.user.updateMany({
    where: { id: userId, totpLastStep: totp.lastStep },
    data: { totpLastStep: totp.step },
  });
  if (consumed.count === 0)
    throw new ConflictError('Authenticator code was used concurrently; request a new code');
}

export interface RequiredTotpMessages {
  notEnabled: string;
  missingCode: string;
  invalidCode: string;
}

/**
 * Fail-closed step-up + consume in one call, for flows where TOTP enrollment
 * is mandatory (admin role change, staff epoch settle, payout address).
 * Throws the caller-specific messages verbatim.
 */
export async function requireTotpStepUpTx(tx: any, userId: string, code: any, messages: RequiredTotpMessages): Promise<void> {
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { totpEnabledAt: true, totpSecretEnc: true, totpLastStep: true },
  });
  if (!user.totpEnabledAt || !user.totpSecretEnc)
    throw new ValidationError(messages.notEnabled);
  if (!code)
    throw new ValidationError(messages.missingCode);
  const check = verifyTotpCode(decryptTotpSecret(user.totpSecretEnc), code, user.totpLastStep);
  if (!check.matched || check.step === null)
    throw new ValidationError(messages.invalidCode);
  const consumed = await tx.user.updateMany({
    where: { id: userId, totpLastStep: user.totpLastStep },
    data: { totpLastStep: check.step },
  });
  if (consumed.count === 0)
    throw new ConflictError('Authenticator code was used concurrently; request a new code');
}
