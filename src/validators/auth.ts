import { z } from 'zod';
import { passwordPolicy } from '../config/env.js';

/** Shared, strict (.strict()) schemas: unknown fields are rejected, not ignored. */
export const registerSchema = z
  .object({
    email: z.string().email('Invalid email').max(255).toLowerCase().trim(),
    password: passwordPolicy,
    firstName: z.string().trim().min(1).max(100).optional(),
    lastName: z.string().trim().min(1).max(100).optional(),
    displayName: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z.string().email('Invalid email').max(255).toLowerCase().trim(),
    password: z.string().min(1).max(128),
  })
  .strict();

export const refreshSchema = z.object({ refreshToken: z.string().min(1).max(512) }).strict();

export const forgotPasswordSchema = z
  .object({ email: z.string().email('Invalid email').max(255).toLowerCase().trim() })
  .strict();

export const resetPasswordSchema = z
  .object({
    token: z.string().min(1).max(512),
    password: passwordPolicy,
  })
  .strict();

export const verifyEmailSchema = z.object({ token: z.string().min(1).max(512) }).strict();

export const resendVerificationSchema = z
  .object({ email: z.string().email('Invalid email').max(255).toLowerCase().trim() })
  .strict();

/** 6-digit TOTP code, or a recovery code like "abc12-def34". */
export const totpCodeSchema = z
  .string()
  .trim()
  .min(6)
  .max(32)
  .regex(/^(\d{6}|[0-9a-fA-F]{4,}-[0-9a-fA-F]{4,})$/, 'Enter a 6-digit authenticator code or a recovery code');

export const verifyTotpSchema = z
  .object({
    totpChallengeToken: z.string().min(1).max(4096),
    code: totpCodeSchema,
  })
  .strict();

export const confirmTotpSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app'), password: z.string().min(1).max(128) }).strict();
export const enrollTotpSchema = z.object({ password: z.string().min(1).max(128) }).strict();

export const disableTotpSchema = z
  .object({
    password: z.string().min(1).max(128),
    code: totpCodeSchema,
  })
  .strict();

export const regenerateRecoverySchema = disableTotpSchema;

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export type ResendVerificationInput = z.infer<typeof resendVerificationSchema>;
export type VerifyTotpInput = z.infer<typeof verifyTotpSchema>;
export type ConfirmTotpInput = z.infer<typeof confirmTotpSchema>;
export type EnrollTotpInput = z.infer<typeof enrollTotpSchema>;
export type DisableTotpInput = z.infer<typeof disableTotpSchema>;
export type RegenerateRecoveryInput = z.infer<typeof regenerateRecoverySchema>;
