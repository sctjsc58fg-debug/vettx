/**
 * Durable signer idempotency (correlationId -> tx hash), backed by Postgres.
 *
 * Why this exists: the API claims a ledger intent, then asks the signer to
 * broadcast. If the signer restarts (or two retries race) and has forgotten a
 * broadcast it already sent, the retry pays TWICE. So every send gets a
 * SignerBroadcast row claimed BEFORE anything is signed:
 *   - CLAIMED    broadcast in flight (or crashed mid-flight; reclaimable
 *                after expiresAt)
 *   - COMPLETED  txHash is final; replays return it without re-sending
 *   - FAILED     broadcast definitively did not land (reclaimable)
 * The row is keyed by correlationId and bound to a payload hash, so one
 * correlationId can never be reused for a different amount/destination.
 */
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { Network } from '@prisma/client';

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

export type ClaimResult =
  | { kind: 'claimed' } // caller owns this row and may broadcast now
  | { kind: 'completed'; txHash: string } // already broadcast; return this hash
  | { kind: 'in-flight' } // another attempt owns it; caller must not send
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
    if (row.status === 'CLAIMED' && row.expiresAt.getTime() > Date.now()) return { kind: 'in-flight' };
    // FAILED, or CLAIMED but expired (previous attempt crashed): reclaim atomically.
    const reclaimed = await prisma.signerBroadcast.updateMany({
      where: { correlationId, payloadHash: hash, status: row.status, expiresAt: row.expiresAt },
      data: { status: 'CLAIMED', expiresAt: new Date(Date.now() + CLAIM_TTL_MS), attempts: { increment: 1 }, lastError: null },
    });
    return reclaimed.count === 1 ? { kind: 'claimed' } : { kind: 'in-flight' };
  }
}

export async function completeBroadcast(correlationId: string, txHash: string): Promise<void> {
  await prisma.signerBroadcast.update({ where: { correlationId }, data: { status: 'COMPLETED', txHash, lastError: null } });
}

export async function failBroadcast(correlationId: string, error: string): Promise<void> {
  await prisma.signerBroadcast.update({ where: { correlationId }, data: { status: 'FAILED', lastError: error.slice(0, 500) } });
}
