import { z } from 'zod';
import { Network, AssetCode } from '@prisma/client';
const amountStr = z.string().trim().regex(/^\d+(\.\d{1,18})?$/, 'Use a decimal string amount');
export const poolDepositIntentSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), denomination: amountStr }).strict();
export const poolFundSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), denomination: amountStr, idempotencyKey: z.string().trim().min(8).max(128) }).strict();
export const poolWithdrawSchema = z.object({
  network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), denomination: amountStr,
  noteIds: z.array(z.string().cuid()).min(1).max(100).optional(),
  toAddress: z.string().trim().min(4).max(128),
  idempotencyKey: z.string().trim().min(8).max(128),
  totpCode: z.string().trim().min(6).max(8).optional()
}).strict();
export const poolSettleSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), force: z.boolean().optional() }).strict();
export type PoolDepositIntentInput = z.infer<typeof poolDepositIntentSchema>;
export type PoolFundInput = z.infer<typeof poolFundSchema>;
export type PoolWithdrawInput = z.infer<typeof poolWithdrawSchema>;