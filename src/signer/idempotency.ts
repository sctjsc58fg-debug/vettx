/**
 * Durable signer idempotency (correlationId -> tx hash), backed by Postgres.
 *
 * Why this exists: the API claims a ledger intent, then asks the signer to
 * broadcast. If the signer restarts (or two retries race) and has forgotten a
 * broadcast it already sent, the retry pays TWICE. So every send gets a
 * SignerBroadcast row claimed BEFORE anything is signed:
 *   - CLAIMED    broadcast in flight (or crashed mid-flight; reclaimable
 *                after expiresAt -- and only after API-side on-chain
 *                discovery finds nothing; see reclaim guards below)
 *   - COMPLETED  txHash is final; replays return it without re-sending
 *   - FAILED     broadcast DEFINITELY did not land (reclaimable). Only
 *                explicit pre-broadcast refusals may land here.
 *   - UNKNOWN    broadcast may have landed (timeout after send, crash
 *                mid-flight, ambiguous RPC error). NEVER auto-reclaimed:
 *                a retry returns in-flight/unknown and the API must run
 *                on-chain discovery (or an operator) before any re-send.
 * The row is keyed by correlationId and bound to a payload hash, so one
 * correlationId can never be reused for a different amount/destination.
 */
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { Network } from '@prisma/client';
import { normalizeTxHash } from '../utils/txHash.js';

const prisma = new PrismaClient({ log: ['error'] });

/** How long a CLAIMED row blocks re-broadcast before a retry may reclaim it. */
const CLAIM_TTL_MS = 10 * 60 * 1000;

export interface BroadcastPayload {
  fromUserId: string;
  network: Network;
  asset: string;
  amount: string;
  toAddress: string;
  fromIndex: number;
}

export function payloadHash(p: BroadcastPayload): string {
  return createHash('sha256')
    .update([p.fromUserId, p.network, p.asset, p.amount, p.toAddress, String(p.fromIndex)].join('|'))
    .digest('hex');
}

/** Error codes that POSITIVELY prove nothing was broadcast (refused before signing/sending). */
export const DEFINITE_NO_BROADCAST_CODES = new Set(['INVALID_ADDRESS', 'INVALID_AMOUNT', 'AMOUNT_TOO_LARGE', 'UNSUPPORTED', 'UNSUPPORTED_ASSET', 'INSUFFICIENT_FUNDS', 'INVALID_DESTINATION', 'CORRELATION_PAYLOAD_MISMATCH', 'TX_HASH_ALREADY_RECORDED', 'FEE_TOO_HIGH', 'TX_NOT_AUTHORIZED', 'APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'DAILY_LIMIT_EXCEEDED', 'AUTHORIZATION_REQUIRED', 'AUTHORIZATION_USED', 'AUTHORIZATION_EXPIRED', 'AUTHORIZATION_PAYLOAD_MISMATCH']);
export function isDefiniteNoBroadcastCode(code: string | undefined): boolean {
  return !!code && DEFINITE_NO_BROADCAST_CODES.has(code);
}

export type ClaimResult =
  | { kind: 'claimed' } // caller owns this row and may broadcast now
  | { kind: 'completed'; txHash: string } // already broadcast; return this hash
  | { kind: 'in-flight' } // another attempt owns it; caller must not send
  | { kind: 'unknown' } // previous attempt may have landed; discovery required, never auto-resend
  | { kind: 'payload-mismatch' }; // correlationId reused for a DIFFERENT send

/** Atomically claim correlationId for this exact payload, or report its state. */
export async function claimBroadcast(correlationId: string, p: BroadcastPayload): Promise<ClaimResult> {
  const hash = payloadHash(p);
  try {
    await prisma.signerBroadcast.create({
      data: {
        correlationId,
        payloadHash: hash,
        network: p.network,
        status: 'CLAIMED',
        expiresAt: new Date(Date.now() + CLAIM_TTL_MS),
      },
    });
    return { kind: 'claimed' };
  } catch {
    // Row exists: inspect and decide.
    const row = await prisma.signerBroadcast.findUnique({ where: { correlationId } });
    if (!row) return { kind: 'in-flight' }; // raced delete; treat conservatively
    if (row.payloadHash !== hash) return { kind: 'payload-mismatch' };
    if (row.status === 'COMPLETED' && row.txHash) return { kind: 'completed', txHash: row.txHash };
    if ((row as any).status === 'UNKNOWN') return { kind: 'unknown' }; // never auto-reclaim: may have landed
    if (row.status === 'CLAIMED' && row.expiresAt.getTime() > Date.now()) return { kind: 'in-flight' };
    if (row.status === 'CLAIMED') {
      // Expired CLAIMED = previous attempt crashed mid-flight; it may have
      // broadcast. Do NOT reclaim blindly (that is the double-pay path):
      // park it UNKNOWN and require API-side discovery / operator action.
      await prisma.signerBroadcast.updateMany({
        where: { correlationId, payloadHash: hash, status: 'CLAIMED', expiresAt: row.expiresAt },
        data: { status: 'UNKNOWN' as never, lastError: 'claim expired mid-flight; broadcast outcome unknown (discovery required before any re-send)' },
      }).catch(() => undefined);
      return { kind: 'unknown' };
    }
    // FAILED (definite no-broadcast only): reclaim atomically.
    const reclaimed = await prisma.signerBroadcast.updateMany({
      where: { correlationId, payloadHash: hash, status: 'FAILED', expiresAt: row.expiresAt },
      data: { status: 'CLAIMED', expiresAt: new Date(Date.now() + CLAIM_TTL_MS), attempts: { increment: 1 }, lastError: null },
    });
    return reclaimed.count === 1 ? { kind: 'claimed' } : { kind: 'in-flight' };
  }
}

/**
 * Persist the SIGNED tx hash BEFORE broadcasting (called from chains.ts
 * between sign and submit). If the process dies after broadcast but before
 * completeBroadcast, the exact hash is already durable: the API looks it up
 * by correlationId and verifies THAT hash on-chain, instead of matching any
 * look-alike transfer by sender/recipient/amount (which let sweep #1 "prove"
 * sweeps 2-9). A hash already recorded for a DIFFERENT correlationId is never
 * reused: refuse definite (nothing broadcast by us for this correlation).
 */
export async function recordSignedBroadcast(correlationId: string, network: Network, txHash: string): Promise<string> {
  const canonical = normalizeTxHash(network, txHash);
  const clash = await prisma.signerBroadcast.findFirst({ where: { txHash: canonical, correlationId: { not: correlationId } }, select: { correlationId: true } });
  if (clash) throw Object.assign(new Error('Signed txHash already recorded for correlationId ' + clash.correlationId + '; refusing to broadcast/reuse'), { code: 'TX_HASH_ALREADY_RECORDED' });
  await prisma.signerBroadcast.update({ where: { correlationId }, data: { txHash: canonical } });
  return canonical;
}

/** Exact-hash lookup for API-side post-error discovery: the hash recorded pre-broadcast for this correlationId, if any. */
export async function lookupBroadcast(correlationId: string): Promise<{ correlationId: string; network: Network; status: string; txHash: string | null } | null> {
  const row = await prisma.signerBroadcast.findUnique({ where: { correlationId }, select: { correlationId: true, network: true, status: true, txHash: true } });
  return row ? { ...row, status: String(row.status) } : null;
}

export async function completeBroadcast(correlationId: string, txHash: string): Promise<void> {
  await prisma.signerBroadcast.update({ where: { correlationId }, data: { status: 'COMPLETED', txHash, lastError: null } });
}

export async function failBroadcast(correlationId: string, error: string, opts?: { definite?: boolean }): Promise<void> {
  // Default (no definite proof) -> UNKNOWN, never the reclaimable FAILED:
  // a timeout after sendRPC may have landed the tx, and a retry that
  // re-claims FAILED would broadcast it a second time.
  const status = opts?.definite ? 'FAILED' : 'UNKNOWN';
  await prisma.signerBroadcast.update({ where: { correlationId }, data: { status: status as never, lastError: error.slice(0, 500) } });
}

/** Operator/API escape hatch: after on-chain discovery proves nothing landed, allow reclaim. */
export async function resolveUnknownAsNotSent(correlationId: string): Promise<void> {
  await prisma.signerBroadcast.updateMany({ where: { correlationId, status: 'UNKNOWN' as never }, data: { status: 'FAILED', lastError: 'operator/discovery: proven not sent; reclaimable' } });
}
