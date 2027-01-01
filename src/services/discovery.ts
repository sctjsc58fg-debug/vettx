import { Network, AssetCode } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { chainService, normalizeTronAddress } from './chain.service.js';
import { normalizeTxHash } from '../utils/txHash.js';
import { lookupBroadcastRemote } from '../utils/signerClient.js';
import { parseDecimalToBigInt } from '../utils/money.js';

export interface DiscoverArgs {
  userId: string;
  network: Network;
  asset: AssetCode;
  amount: string;
  toAddress: string;
  after: Date;
  /** Stable signer correlationId of THIS send (e.g. withdrawal_<id>). The exact signed hash is looked up by it. */
  correlationId?: string;
  /** Explicit signed hash to verify (takes precedence over the signer lookup). */
  expectedTxHash?: string;
}

/**
 * Errors that POSITIVELY prove no broadcast happened (validation refusal,
 * signer ceiling, invalid address, insufficient funds at sign time, signer
 * disabled/not configured). Everything else -- timeouts, connection resets,
 * generic BROADCAST_FAILED, in-flight conflicts -- is UNKNOWN: the tx may
 * have landed, so callers must not reverse/roll back on it, and must NOT run
 * amount-matching "discovery" (see below).
 */
export function isDefiniteNoBroadcast(err: unknown): boolean {
  const e: any = err;
  const code = String(e?.code ?? '');
  const msg = String(e?.message ?? err ?? '');
  const definiteCodes = new Set(['INVALID_ADDRESS', 'INVALID_AMOUNT', 'AMOUNT_TOO_LARGE', 'UNSUPPORTED', 'UNSUPPORTED_ASSET', 'INSUFFICIENT_FUNDS', 'CORRELATION_PAYLOAD_MISMATCH', 'INVALID_DESTINATION', 'TX_HASH_ALREADY_RECORDED', 'TX_NOT_AUTHORIZED', 'APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'DAILY_LIMIT_EXCEEDED', 'AUTHORIZATION_REQUIRED', 'AUTHORIZATION_USED', 'AUTHORIZATION_EXPIRED', 'AUTHORIZATION_PAYLOAD_MISMATCH']);
  if (definiteCodes.has(code)) return true;
  if (e?.status === 400 && code !== 'BROADCAST_FAILED') return true;
  return /requires SIGNER_ENABLED|WALLET_MASTER_SECRET not configured|SIGNER_URL is not configured|Invalid destination|exceeds signer per-send|Insufficient funds|did not return a real on-chain tx hash|escrow release requires/i.test(msg);
}

/**
 * Exact-hash verification: re-read THIS transaction on-chain and require the
 * recipient + amount to match the intended send. This is the ONLY proof a
 * failed send landed. Matching any transfer with the same sender/recipient/
 * amount is forbidden: identical legitimate sends are routine (nine 0.1 ETH
 * pool sweeps, repeat 10 TRX orders), so sweep #1 would "prove" sweeps 2-9
 * that never happened -- and on Tron the old incoming-transfer scan could
 * even pass off the user's own deposit as the payout proof.
 */
async function verifyExactTxHash(a: DiscoverArgs, txHash: string): Promise<string | null> {
  const canonical = normalizeTxHash(a.network, txHash);
  if (await txHashRecordedElsewhere(canonical, a)) return null;
  let verified: Awaited<ReturnType<typeof chainService.verifyTx>>;
  try {
    verified = await chainService.verifyTx(a.network, canonical, a.asset, a.toAddress);
  } catch {
    return null;
  }
  if (verified.txHash !== canonical) return null;
  const gotTo = a.network === Network.TRON ? normalizeTronAddress(verified.toAddress) : verified.toAddress;
  const wantTo = a.network === Network.TRON ? normalizeTronAddress(a.toAddress) : a.toAddress;
  if (gotTo.toLowerCase() !== wantTo.toLowerCase()) return null;
  try {
    if (parseDecimalToBigInt(verified.receivedAmount) !== parseDecimalToBigInt(a.amount)) return null;
  } catch {
    return null;
  }
  return canonical;
}

/**
 * Never reuse a hash already recorded elsewhere: if this exact txHash is
 * bound to a different signer correlation, withdrawal, pool payout, or order
 * release, it cannot also prove THIS send. The caller's own record (implied
 * by correlationId prefix) is excluded.
 */
export async function txHashRecordedElsewhere(canonicalTxHash: string, a: Pick<DiscoverArgs, 'correlationId'>): Promise<boolean> {
  const corr = a.correlationId ?? '';
  const signerClash = await prisma.signerBroadcast.findFirst({ where: { txHash: canonicalTxHash, correlationId: { not: corr } }, select: { correlationId: true } }).catch(() => null);
  if (signerClash) return true;
  const withdrawalId = corr.startsWith('withdrawal_') ? corr.slice('withdrawal_'.length) : null;
  const payoutId = corr.startsWith('pool_') && !corr.startsWith('pool_sweep_') ? corr.slice('pool_'.length) : null;
  const orderId = corr.startsWith('order_release_') ? corr.slice('order_release_'.length) : null;
  if (await prisma.withdrawal.findFirst({ where: { txHash: canonicalTxHash, ...(withdrawalId ? { id: { not: withdrawalId } } : {}) }, select: { id: true } }).catch(() => null)) return true;
  if (await prisma.poolPayout.findFirst({ where: { txHash: canonicalTxHash, ...(payoutId ? { id: { not: payoutId } } : {}) }, select: { id: true } }).catch(() => null)) return true;
  if (await prisma.order.findFirst({ where: { releasedTxHash: canonicalTxHash, ...(orderId ? { id: { not: orderId } } : {}) }, select: { id: true } }).catch(() => null)) return true;
  return false;
}

// Per-chain exact-hash dispatch (names retained; no sender/recipient/amount scanning).
async function discoverEvm(a: DiscoverArgs, txHash: string): Promise<string | null> { return verifyExactTxHash(a, txHash); }
async function discoverBtc(a: DiscoverArgs, txHash: string): Promise<string | null> { return verifyExactTxHash(a, txHash); }
async function discoverSolana(a: DiscoverArgs, txHash: string): Promise<string | null> { return verifyExactTxHash(a, txHash); }
async function discoverXrp(a: DiscoverArgs, txHash: string): Promise<string | null> { return verifyExactTxHash(a, txHash); }
async function discoverTron(a: DiscoverArgs, txHash: string): Promise<string | null> { return verifyExactTxHash(a, txHash); }
async function discoverXmr(a: DiscoverArgs, txHash: string): Promise<string | null> {
  // verifyTx(XMR) only resolves INCOMING wallet transfers; an outgoing sweep
  // must be proven from the wallet's own out-transfer record for this txid.
  const url = (env.XMR_WALLET_RPC_URL || '').replace(/\/$/, '');
  if (!url) return verifyExactTxHash(a, txHash);
  try {
    const canonical = normalizeTxHash(a.network, txHash);
    if (await txHashRecordedElsewhere(canonical, a)) return null;
    const targetAtomic = parseDecimalToBigInt(a.amount) / 10n ** 6n;
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'get_transfer_by_txid', params: { txid: canonical } }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return null;
    const transfers: any[] = ((await r.json()) as any)?.result?.transfers ?? [];
    const out = transfers.find((t) => t?.type === 'out' && !t?.double_spend_seen && String(t?.address ?? '') === a.toAddress && BigInt(t?.amount ?? 0) === targetAtomic && targetAtomic > 0n);
    return out ? canonical : null;
  } catch {
    return null;
  }
}

/**
 * Post-error proof that a send landed, by EXACT hash only:
 *  1. the signed hash persisted by the signer BEFORE broadcast for this
 *     caller's correlationId (or an explicit expectedTxHash), then
 *  2. on-chain verification of that exact transaction (recipient + amount),
 *  3. refused if the hash is already recorded for a different send.
 * No hash (signer never signed / definite refusal) -> null: fail closed.
 * Amount/sender/recipient matching is deliberately NOT a fallback.
 */
export async function discoverOutgoingTx(a: DiscoverArgs): Promise<string | null> {
  try {
    let txHash: string | null = a.expectedTxHash ?? null;
    if (!txHash && a.correlationId && env.SIGNER_ENABLED && env.SIGNER_URL) {
      const row = await lookupBroadcastRemote(a.correlationId);
      txHash = row?.txHash ?? null;
    }
    if (!txHash) return null;
    if (a.network === Network.SEPOLIA || a.network === Network.ETHEREUM || a.network === Network.BSC) return await discoverEvm(a, txHash);
    if (a.network === Network.BITCOIN) return await discoverBtc(a, txHash);
    if (a.network === Network.SOLANA || a.network === Network.SOLANA_DEVNET) return await discoverSolana(a, txHash);
    if (a.network === Network.XRP) return await discoverXrp(a, txHash);
    if (a.network === Network.TRON) return await discoverTron(a, txHash);
    if (a.network === Network.MONERO) return await discoverXmr(a, txHash);
  } catch { return null; }
  return null;
}
