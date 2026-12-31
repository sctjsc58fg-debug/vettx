
import { z } from 'zod';
import { Network, AssetCode, PaymentMethod } from '@prisma/client';
import { normalizeTxHash } from '../utils/txHash.js';
export const depositAddressSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode) }).strict();
export const payoutAddressSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), address: z.string().trim().min(4).max(128), label: z.string().trim().max(100).optional(), totpCode: z.string().trim().min(6).max(8).optional() }).strict();
export const paymentDetailsSchema = z.object({
  method: z.nativeEnum(PaymentMethod),
  accountHolder: z.string().trim().min(1).max(150),
  bankName: z.string().trim().max(150).optional(),
  // NOTE: structured fields only. Full card PAN rejected by pattern/length guard below.
  accountNumber: z.string().trim().min(4).max(34).regex(/^[A-Za-z0-9 -]+$/).optional(),
  iban: z.string().trim().min(8).max(34).regex(/^[A-Z0-9]+$/i).optional(),
  currency: z.string().trim().toUpperCase().length(3).default('USD'),
  instructions: z.string().trim().max(500).optional(),
}).strict().refine(v=>!/(\d[ -]?){13,19}/.test((v.accountNumber??'')+(v.iban??'')), {message:'Card PAN-like values are not accepted; use bank account/IBAN or cash instructions'});
export const confirmPaymentDetailsSchema = z.object({}).strict();
export const fiatSentSchema = z.object({ amount: z.coerce.number().positive().max(99999999.99), reference: z.string().trim().max(120).optional(), proofHash: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:\-]{7,127}$/, 'proofHash must be a payment proof hash/reference of at least 8 sane characters').optional() }).strict();
export const confirmFiatSchema = z.object({ payoutAddress: z.string().trim().min(4).max(128), totpCode: z.string().trim().min(6).max(8).optional() }).strict();
export const disputeSchema = z.object({ reason: z.string().trim().min(3).max(200), details: z.string().trim().max(2000).optional() }).strict();
export const disputeProofSchema = z.object({ proofHash: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:\-]{7,127}$/, 'proofHash must be a payment proof hash/reference of at least 8 sane characters') }).strict();
export const resolveDisputeSchema = z.object({ status: z.enum(['RESOLVED','REJECTED']), resolution: z.string().trim().min(1).max(2000), outcome: z.enum(['RELEASE_TO_BUYER','REFUND_TO_SELLER']), totpCode: z.string().trim().min(6).max(8).optional() }).strict();
export const discussionPostSchema = z.object({ content: z.string().trim().min(1).max(2000) }).strict();
export const ledgerQuerySchema = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) }).strict();
export const topUpSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), privacyMode: z.boolean().optional(), denomination: z.string().trim().regex(/^\d+(\.\d{1,18})?$/).optional() }).strict();
export const claimDepositSchema = z.object({ txHash: z.string().trim().min(8).max(256), network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), intentId: z.string().cuid().optional() }).strict()
  // Per-chain format (utils/txHash.ts): EVM 0x+64hex, BTC/XRP/TRON/MONERO ^[0-9a-f]{64}$ canonical, Solana base58. Rejects e.g. BTC `<txid>#1` before it can reach any explorer URL.
  .superRefine((v, ctx) => { try { normalizeTxHash(v.network, v.txHash); } catch { ctx.addIssue({ code: 'custom', path: ['txHash'], message: 'Invalid txHash format for ' + v.network }); } });
export const withdrawalSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), amount: z.string().max(32).regex(/^(?!0+(\.0+)?$)\d+(\.\d{1,18})?$/), toAddress: z.string().trim().min(4).max(128), idempotencyKey: z.string().trim().min(8).max(128), totpCode: z.string().trim().min(6).max(8).optional(), privacyMode: z.boolean().optional() }).strict();
export const batchSchema = z.object({ network: z.nativeEnum(Network), asset: z.nativeEnum(AssetCode), withdrawalIds: z.array(z.string().cuid()).min(1).max(100), memo: z.string().trim().max(500).optional(), totpCode: z.string().trim().min(6).max(8).optional() }).strict();
export type WithdrawalInput = z.infer<typeof withdrawalSchema>;
export type DepositAddressInput=z.infer<typeof depositAddressSchema>; export type PaymentDetailsInput=z.infer<typeof paymentDetailsSchema>;
export type FiatSentInput=z.infer<typeof fiatSentSchema>; export type ConfirmFiatInput=z.infer<typeof confirmFiatSchema>;
export type DisputeInput=z.infer<typeof disputeSchema>; export type ResolveDisputeInput=z.infer<typeof resolveDisputeSchema>;
export type DisputeProofInput=z.infer<typeof disputeProofSchema>;
export type DiscussionPostInput=z.infer<typeof discussionPostSchema>; export type PayoutInput=z.infer<typeof payoutAddressSchema>; export type PayoutAddressInput=PayoutInput;
