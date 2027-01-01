import { Network } from '@prisma/client';
import { ValidationError } from './errors.js';
import { platformFeeWallets } from '../config/fees.js';

/**
 * Collect every address that sent value in a verified on-chain transaction.
 * UTXO chains (BTC) expose the spenders on inputs[]; account chains
 * (EVM/XRP/SOL/TRON) expose a top-level fromAddress and/or transfer inputs[].
 */
export function transferSenderAddresses(verified: any): string[] {
    const out = new Set<string>();
    const add = (v: any) => { const s = String(v ?? '').trim(); if (s) out.add(s); };
    add(verified?.fromAddress);
    for (const i of verified?.inputs ?? []) add(i?.fromAddress);
    return [...out];
}

/**
 * Refuse to credit any on-chain transfer that the platform itself originated.
 *
 * Sweeps (user deposit address -> shared pool hot wallet), payouts, escrow
 * releases and fee sends are all broadcast by the platform's signer or leave
 * a platform-derived address. They are internal balance movements that were
 * already accounted for in the ledger, so no user may claim them as a fresh
 * deposit (which would mint spendable balance out of nothing).
 *
 * Two independent checks:
 *  1. the canonical txHash is recorded in SignerBroadcast (broadcast by us);
 *  2. any sender address is a platform deposit address (per-user or pool) or
 *     the configured platform fee wallet for the network.
 */
export async function assertNotPlatformOriginatedTransfer(
    tx: any,
    a: { network: Network; txHash: string; verified?: any },
): Promise<void> {
    const broadcast = await tx.signerBroadcast.findFirst({
        where: { txHash: a.txHash },
        select: { correlationId: true },
    });
    if (broadcast) {
        throw new ValidationError(
            'Transaction was broadcast by the platform signer (' + broadcast.correlationId +
            '); internal transfers and sweeps cannot be claimed as a deposit',
        );
    }
    const senders = transferSenderAddresses(a.verified);
    if (!senders.length) return;
    const rows = await tx.depositAddress.findMany({
        where: {
            network: a.network,
            OR: senders.map((addr) => ({ address: { equals: addr, mode: 'insensitive' as const } })),
        },
        select: { address: true, userId: true },
        take: 1,
    });
    if (rows.length) {
        throw new ValidationError(
            'Transaction originates from a platform deposit address; sweeps and internal transfers cannot be credited as a deposit',
        );
    }
    const feeWallet = platformFeeWallets()[a.network];
    if (feeWallet && senders.some((s) => s.toLowerCase() === feeWallet.toLowerCase())) {
        throw new ValidationError(
            'Transaction originates from the platform fee wallet; platform transfers cannot be credited as a deposit',
        );
    }
}
