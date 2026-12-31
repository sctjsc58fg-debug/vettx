import { z } from 'zod';
import { Network, AssetCode } from '@prisma/client';
const amountStr = z.string().trim().regex(/^\d+(\.\d{1,18})?$/, 'Use a decimal string amount');
export const privacySettingsSchema = z.object({ enabled: z.boolean(), minDelaySec: z.number().int().min(0).max(604800).optional(), maxDelaySec: z.number().int().min(0).max(604800).optional() }).strict().refine((v) => v.minDelaySec == null || v.maxDelaySec == null || v.maxDelaySec >= v.minDelaySec, { message: 'maxDelaySec must be >= minDelaySec' });
export const poolDepositIntentSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), denomination: amountStr, privacyMode: z.boolean().optional() }).strict();
export const poolFundSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), denomination: amountStr, idempotencyKey: z.string().trim().min(8).max(128) }).strict();
export const poolWithdrawSchema = z.object({
  network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), denomination: amountStr,
  noteIds: z.array(z.string().cuid()).min(1).max(100).optional(),
  toAddress: z.string().trim().min(4).max(128),
  idempotencyKey: z.string().trim().min(8).max(128),
  totpCode: z.string().trim().min(6).max(8).optional(),
  privacyMode: z.boolean().optional()
}).strict();
export const poolSettleSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), force: z.boolean().optional(), totpCode: z.string().trim().min(6).max(8).optional() }).strict();
export type PoolDepositIntentInput = z.infer<typeof poolDepositIntentSchema>;
export type PrivacySettingsInput = z.infer<typeof privacySettingsSchema>;
export type PoolFundInput = z.infer<typeof poolFundSchema>;
export type PoolWithdrawInput = z.infer<typeof poolWithdrawSchema>;