import { OrderStatus, Network, AssetCode, Prisma, Role, DepositStatus, LedgerEntryType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { walletService } from './wallet.service.js';
import { chainService, netToAddress } from './chain.service.js';
import { requirePlatformFeeWallet } from '../config/fees.js';
import { discussionStore } from './discussion.service.js';
import { requiredConfirmations, confirmingTimeoutMinutes, explorerTxUrl, poolDenominations, poolAccountName } from '../config/networks.js';
import { decideConfirmingRedrive, classifyVerifyFailure, type ConfirmingVerifyOutcome } from '../utils/confirmingDeposit.js';
import { decomposeAmount } from '../utils/denomBreakdown.js';
import { screenAddress } from '../utils/screen.js';
import { decryptTotpSecret, verifyTotpCode } from '../utils/totp.js';
import { ledgerBalanceBigInt, lockWalletAccountTx, applyLedgerBalanceDeltaTx, applyLedgerBalanceDeltasTx, ledgerSignedDeltaBigInt } from '../utils/ledger.js';
import { parseDecimalToBigInt, tieredFeeAmount, isBelow, bigintToDecimalString, poolNetworkFeeFor } from '../utils/money.js';
import { getPagination, buildPaginatedResponse } from '../utils/pagination.js';
import { creditPoolDepositTx } from './pool.service.js';
import { isValidAddressForNetwork, normalizeEvmAddress } from '../utils/address.js';
import { normalizeTxHash, solanaCreditRecordedOnSiblingNetwork } from '../utils/txHash.js';
import { assertNotPlatformOriginatedTransfer } from '../utils/transferOrigin.js';
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from '../utils/errors.js';
import { auditLog } from '../utils/audit.js';
import { STAFF_WITHDRAWAL_SELECT, STAFF_LIST_NESTED_CAP, serializeSettlementBatchForStaff, serializeWithdrawalForStaff, stripForbiddenStaffFields } from '../utils/staffSerializers.js';
const EVM_ADDRESS_NETWORKS = new Set<Network>([Network.SEPOLIA, Network.ETHEREUM, Network.BSC]);
/** EVM addresses are case-insensitive (RPC returns lowercase, rows are checksummed); base58 chains (SOL/TRON/XRP) stay exact. */
function addressFilter(network: Network, address: string) {
    return EVM_ADDRESS_NETWORKS.has(network) ? { equals: address, mode: 'insensitive' as const } : address;
}
type Actor = { id: string; role: Role };
const isStaff = (a: Actor) => a.role === Role.ADMIN || a.role === Role.MODERATOR;
function partyRole(order: any, actor: any) { if (order.buyerId === actor.id)
    return 'buyer'; if (order.sellerId === actor.id)
    return 'seller'; if (isStaff(actor))
    return 'staff'; return null; }
/** Platform cut: tiered 1%-2% by fiat value = fiatPriceSnapshot (per-unit fiat price) x amount. Throws (fail closed) when the snapshot is missing instead of treating the crypto amount as USD. */
function tieredReleaseFee(grossAmt: any, fiatPriceSnapshot: any) {
    if (fiatPriceSnapshot == null || String(fiatPriceSnapshot).trim() === '')
        throw new ValidationError('Order has no fiatPriceSnapshot (listing price not snapshotted); refusing to compute the platform fee tier');
    const fiatValue = new Prisma.Decimal(grossAmt).times(String(fiatPriceSnapshot)).toString();
    return tieredFeeAmount(grossAmt, fiatValue);
}
async function bump(tx: any, orderId: any, from: any, data: any) {
    const r = await tx.order.updateMany({ where: { id: orderId, status: from }, data: { ...data, version: { increment: 1 } } });
    if (r.count === 0)
        throw new ConflictError('Order was modified concurrently or invalid transition - please retry');
}
async function ledger(tx: any, args: any) {
    const entry = await tx.escrowLedgerEntry.create({ data: { orderId: args.orderId, userId: args.userId, entryType: args.type, account: args.account, counterAccount: args.counter, amount: new Prisma.Decimal(args.amount), asset: args.asset, network: args.network, txRef: args.txRef, idempotencyKey: args.idem, balanceAfter: args.balanceAfter ? new Prisma.Decimal(args.balanceAfter) : undefined, memo: args.memo } });
    // Balance table is updated in the SAME transaction as the ledger row, so
    // reads are O(1) and can never drift from the ledger (both commit or roll back).
    await applyLedgerBalanceDeltaTx(tx, { account: args.account, asset: args.asset, network: args.network, signedDeltaBig: ledgerSignedDeltaBigInt(args.type, args.amount) });
    return entry;
}
/**
 * Gross escrow amount for any release/refund: ONLY funds actually locked.
 * `lockedAmount` is set exclusively when a deposit (or balance-fund) really
 * locked coins; `expectedCryptoAmount` is merely the seller's asking terms
 * and must NEVER be used as money (a dispute opened while AWAITING_DEPOSIT
 * with lockedAmount=null previously "refunded" the full expected amount —
 * 100 ETH of phantom balance for zero deposit). When `requireLockEntry` is
 * set, a matching ESCROW_LOCK ledger entry (order + amount) must also exist,
 * proving the lock really happened. Throws ValidationError otherwise.
 */
async function requireLockedEscrowAmount(client: any, order: any, action: any, requireLockEntry: any = false) {
    const gross = order.lockedAmount?.toString();
    if (!gross || parseDecimalToBigInt(gross) <= 0n)
        throw new ValidationError('Cannot ' + action + ': no locked escrow amount on order ' + order.id + ' (nothing was deposited/locked; expectedCryptoAmount is not funds)');
    if (requireLockEntry) {
        const lock = await client.escrowLedgerEntry.findFirst({ where: { orderId: order.id, entryType: LedgerEntryType.ESCROW_LOCK, amount: new Prisma.Decimal(gross) }, select: { id: true } });
        if (!lock)
            throw new ValidationError('Cannot ' + action + ': no matching ESCROW_LOCK ledger entry for locked amount ' + gross + ' on order ' + order.id + ' (funds were never locked)');
    }
    return gross;
}
/**
 * Hard gate for every money path: the buyer must have explicitly agreed to
 * the exact escrow terms (network/asset/amount snapshot) before any deposit
 * can lock or balance-fund this order. Protects legacy/manufactured rows
 * that carry seller-only terms with no buyer agreement.
 */
function assertBuyerAgreedToTerms(order: any) {
    if (!order.buyerAgreedAt)
        throw new ValidationError('Buyer has not agreed to the escrow terms for this order; escrow cannot be funded until the buyer accepts the seller proposed terms');
    if (String(order.buyerAgreedNetwork) !== String(order.escrowNetwork) || String(order.buyerAgreedAsset) !== String(order.escrowAsset) || String(order.buyerAgreedAmount) !== String(order.expectedCryptoAmount))
        throw new ValidationError('Buyer agreed escrow terms do not match the current escrow terms; re-proposal and fresh buyer agreement required');
}
// Serializable transactions under concurrency legitimately abort with SQLSTATE 40001
// (Prisma surfaces raw failures as P2010, tx conflicts as P2034). Retry those a few times
// with jitter; P2002 (unique idempotency key) is a duplicate, not an error to retry.
const SERIALIZABLE = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 15000 };
function isSerializationConflict(e: any) {
    const code = String(e?.code ?? '');
    const msg = String(e?.message ?? '');
    return code === 'P2034' || ((code === 'P2010' || code === 'P2002') && (msg.includes('40001') || msg.includes('40P01') || /could not serialize|deadlock|write conflict/i.test(msg))) || /could not serialize access due to concurrent update/i.test(msg);
}
async function serializableRetry<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 10; attempt++) {
        try {
            return await prisma.$transaction(fn, SERIALIZABLE);
        }
        catch (e) {
            if (isSerializationConflict(e) && attempt < 9) {
                await new Promise((r) => setTimeout(r, 10 * (attempt + 1) + Math.floor(Math.random() * 20)));
                continue;
            }
            throw e;
        }
    }
    throw new ConflictError('Concurrent transaction - please retry');
}
function serializableCredit<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T | { duplicate: boolean }> {
    // ONLY a genuine duplicate (unique idempotencyKey, P2002) may be reported
    // as {duplicate:true}. A serialization conflict that survived every retry
    // must THROW: returning duplicate here made the job worker mark the
    // job/webhook PROCESSED and the deposit was silently never credited (and
    // never retried). Throwing keeps the job FAILED/retryable instead.
    return serializableRetry(fn).catch((e) => {
        if ((e as { code?: string })?.code === 'P2002')
            return { duplicate: true };
        throw e;
    });
}
export class EscrowService {
    async ensureWalletAccount(userId: string) { return prisma.walletAccount.upsert({ where: { userId }, update: {}, create: { userId } }); }
    /**
     * TOTP step-up (Part 7): verifies a fresh code WITHOUT consuming it.
     * Required when `required` is true (global env flag) OR the user has TOTP enabled.
     * Callers must consume via consumeStepUpTx AFTER all business checks pass (same tx),
     * so failed validation/velocity checks never burn a code. No side effects here.
     */
    async assertStepUpTx(tx: any, userId: string, code: any, required: any, message: any) {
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
    async consumeStepUpTx(tx: any, userId: string, totp: any) {
        if (totp.step === null)
            return;
        const consumed = await tx.user.updateMany({
            where: { id: userId, totpLastStep: totp.lastStep },
            data: { totpLastStep: totp.step },
        });
        if (consumed.count === 0)
            throw new ConflictError('Authenticator code was used concurrently; request a new code');
    }
    async registerPayoutAddress(userId: string, input: any) {
        walletService.assertAssetOnNetwork(input.network, input.asset);
        if (!isValidAddressForNetwork(input.network, input.address))
            throw new ValidationError('Invalid destination address for ' + input.network);
        if (input.network === Network.ETHEREUM || input.network === Network.BSC || input.network === Network.SEPOLIA)
            input = { ...input, address: normalizeEvmAddress(input.address) };
        // Screen BEFORE consuming any TOTP step-up: a blocklisted release
        // destination must never become registrable (escrow releases pay here).
        screenAddress(input.network, input.address);
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, totpEnabledAt: true, totpSecretEnc: true, totpLastStep: true },
        });
        if (!user)
            throw new NotFoundError('User not found');
        // Step-up required globally (TOTP_STEP_UP_REQUIRED) or whenever the user has TOTP enabled.
        const stepUpRequired = env.TOTP_STEP_UP_REQUIRED || Boolean(user.totpEnabledAt) || Boolean(input.totpCode);
        if (stepUpRequired) {
            if (!user.totpEnabledAt || !user.totpSecretEnc) {
                throw new ValidationError('Authenticator app (TOTP) must be enabled before registering a payout address - enable two-factor authentication in your account settings');
            }
            if (!input.totpCode)
                throw new ValidationError('A fresh authenticator code is required to register or change a payout address');
            const check = verifyTotpCode(decryptTotpSecret(user.totpSecretEnc), input.totpCode, user.totpLastStep);
            if (!check.matched || check.step === null)
                throw new ValidationError('Invalid or previously used authenticator code');
            const consumed = await prisma.user.updateMany({
                where: { id: userId, totpLastStep: user.totpLastStep },
                data: { totpLastStep: check.step },
            });
            if (consumed.count === 0)
                throw new ConflictError('Authenticator code was used concurrently; request a new code');
        }
        return prisma.payoutAddress.upsert({
            where: { userId_network_asset_address: { userId, network: input.network, asset: input.asset, address: input.address } },
            update: { label: input.label },
            create: { userId, network: input.network, asset: input.asset, address: input.address, label: input.label },
        });
    }
    async walletBalance(userId: string, network: Network, asset: AssetCode) {
        return bigintToDecimalString(await ledgerBalanceBigInt(prisma, { userId, network, asset }));
    }
    async topUpIntent(userId: string, network: Network, asset: AssetCode, privacyMode: any, denomination: any) {
        await this.ensureWalletAccount(userId);
        walletService.assertAssetOnNetwork(network, asset);
        const { getPrivacySettings } = await import('./pool.service.js');
        const priv = await getPrivacySettings(userId, network, asset);
        const usePrivacy = (privacyMode ?? priv.enabled) && !priv.exempt;
        // Top-ups keep the normal per-user address (they are plain balance
        // deposits, not mixer entries). The mixer anonymity set is the SHARED
        // pool address used by PoolService.depositIntent -- never fork it.
        void denomination;
        const addr = await walletService.freshDepositAddress(userId, network, asset);
        const intent = await prisma.depositIntent.create({ data: { userId, depositAddressId: addr.id, network, asset, requiredConfirmations: requiredConfirmations(network), expiresAt: new Date(Date.now() + env.DEPOSIT_EXPIRY_MINUTES * 60000) } });
        return { depositAddress: addr.address, intentId: intent.id, network, asset, kind: 'TOPUP', privacyMode: usePrivacy, derivationIndex: addr.derivationIndex };
    }
    async claimDepositByTxHash(userId: string, a: any) {
        if (env.CHAIN_PROVIDER !== 'real')
            throw new ValidationError('Browser txHash claims require CHAIN_PROVIDER=real (mock mode uses signed webhooks)');
        a = { ...a, txHash: normalizeTxHash(a.network, a.txHash) };
        const verified = await chainService.verifyTx(a.network, a.txHash, a.asset);
        if (verified.asset !== a.asset)
            throw new ValidationError('Asset mismatch on-chain');
        // Network-bound owner lookup: SOLANA and SOLANA_DEVNET derive the SAME
        // address for a user, so an unfiltered {userId, address} match would let
        // a devnet-verified tx satisfy a mainnet claim (and vice versa) whenever
        // the RPC/genesis checks were bypassed or misconfigured.
        const addrRow = await prisma.depositAddress.findFirst({ where: { userId, address: addressFilter(a.network, verified.toAddress), network: a.network } });
        if (!addrRow) {
            // Pool deposits land on the SHARED pool hot wallet (owned by
            // POOL_OWNER_ID), so the per-user address lookup above can never match
            // and pool depositors previously had NO manual claim route when the
            // watcher path failed. Allow the claim ONLY against the caller's own
            // explicit POOL intent (intentId required): creditTopUp then enforces
            // user/kind/network/asset ownership and the exact tagged denomination
            // before minting anything, so another depositor's payment can never be
            // claimed this way.
            const { POOL_OWNER_ID } = await import('./pool.service.js');
            const poolAddr = await prisma.depositAddress.findFirst({ where: { address: addressFilter(a.network, verified.toAddress), network: a.network, userId: POOL_OWNER_ID } });
            if (!poolAddr)
                throw new ValidationError('Tx destination is not a deposit address of this user on ' + a.network);
            if (!a.intentId)
                throw new ValidationError('Pool deposit claims must specify intentId (the pool deposit intent that funded this tx); without it the shared pool address cannot attribute the payment safely');
            return this.creditTopUp({ userId, txHash: verified.txHash, network: a.network, asset: a.asset, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress, intentId: a.intentId });
        }
        // Key/store ONLY the canonical hash from the chain response, never the user-supplied string.
        return this.creditTopUp({ userId, txHash: verified.txHash, network: a.network, asset: a.asset, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress, intentId: a.intentId });
    }
    async creditTopUp(a: any) {
        // Never credit amounts or recipients from webhook payloads; verify every tx against the configured node.
        a = { ...a, txHash: normalizeTxHash(a.network, a.txHash) };
        const verified = await chainService.verifyTx(a.network, a.txHash, a.asset);
        if (verified.asset !== a.asset)
            throw new ValidationError('Asset mismatch on-chain');
        // One canonical hash, taken from the chain response: every idempotency
        // key, counter account, txRef and intent.txHash below uses this form,
        // so case/suffix variants of one real deposit collapse to one credit.
        a = { ...a, txHash: verified.txHash, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress };
        const required = requiredConfirmations(a.network);
        return serializableCredit(async (tx) => {
            // Internal sweeps/payouts/releases are platform-originated (from a
            // platform address or broadcast by our signer) and were already
            // accounted for — never a user deposit.
            await assertNotPlatformOriginatedTransfer(tx, { network: a.network, txHash: a.txHash, verified });
            // Lock matching intent row when provided (reduces concurrent credit races)
            if (a.intentId) {
                await tx.$executeRaw `SELECT id FROM "DepositIntent" WHERE id = ${a.intentId} FOR UPDATE`;
            }
            // One uniqueness key per on-chain transfer across ALL credit paths
            // (top-up, order, pool). Legacy pool-deposit: rows are also checked
            // so pre-fix credits can never be credited a second time under the
            // unified key.
            const existing = await tx.escrowLedgerEntry.findFirst({
                where: { idempotencyKey: { in: ['deposit:' + a.network + ':' + a.txHash, 'pool-deposit:' + a.network + ':' + a.txHash] } },
                select: { id: true },
            });
            if (existing)
                return { duplicate: true };
            // Solana family: same signature must never credit on BOTH mainnet and devnet.
            if (await solanaCreditRecordedOnSiblingNetwork(tx, a.network, a.txHash))
                return { duplicate: true };
            // Implicit (no intentId) lookup is restricted to PLAIN top-up
            // intents: an ORDER-bound intent is escrow money and must only be
            // credited through processVerifiedDeposit (lock + underpaid/late
            // handling), and a POOL intent only through its tagged exact amount.
            const intent = a.intentId
                ? await tx.depositIntent.findFirst({ where: { id: a.intentId, userId: a.userId } })
                : await tx.depositIntent.findFirst({ where: { userId: a.userId, network: a.network, asset: a.asset, status: { in: [DepositStatus.PENDING, DepositStatus.CONFIRMING] }, orderId: null, kind: { not: 'POOL' } }, orderBy: { createdAt: 'asc' } });
            if (!intent)
                throw new ValidationError('No matching top-up intent');
            // An ORDER-bound intent (explicitly passed or otherwise) can never be
            // consumed as a top-up credit: that would mark it CREDITED as
            // spendable available balance while the order never locked.
            if (intent.orderId)
                throw new ValidationError('Deposit intent belongs to an order; escrow deposits are locked through the order deposit path, not credited as a top-up');
            // Only an open intent can be credited. An explicit intentId that is
            // already CREDITED (or FAILED/EXPIRED/UNDERPAID/...) must never mint a
            // second credit — the duplicate-tx replay above already returned
            // {duplicate:true} via the canonical ledger key.
            if (intent.status !== DepositStatus.PENDING && intent.status !== DepositStatus.CONFIRMING)
                throw new ValidationError('Deposit intent is not creditable (status ' + intent.status + '); expected PENDING or CONFIRMING');
            if (intent.network !== a.network || intent.asset !== a.asset)
                throw new ValidationError('Deposit intent network or asset mismatch');
            if (intent.depositAddressId) {
                const expectedAddress = await tx.depositAddress.findUnique({ where: { id: intent.depositAddressId } });
                if (!expectedAddress || expectedAddress.address.toLowerCase() !== a.toAddress.toLowerCase())
                    throw new ValidationError('Verified deposit recipient does not match the user deposit address');
            }
            else if (intent.kind !== 'POOL') {
                throw new ValidationError('Deposit intent is not bound to a wallet address');
            }
            // Multi-output txs (esp. BTC payment+change): credit ONLY the NET inflow
            // to the expected deposit address (outputs paying it minus inputs spent
            // from it), never the gross outputs. A withdrawal tx pays the destination
            // and returns change to this same address: gross outputs = payment +
            // change, but net = -(payment+fee) — the change was already the user's
            // balance, so crediting it again mints phantom spendable balance.
            // verified.outputs/inputs are populated by the BTC/XMR/Solana/Tron
            // verifiers (per-destination transfers: Solana CPI inners, Tron
            // multi-contract txs); other chains report a single native transfer.
            if (verified.outputs?.length || verified.inputs?.length) {
                const expectedAddr = intent.depositAddressId ? (await tx.depositAddress.findUnique({ where: { id: intent.depositAddressId } }))?.address ?? a.toAddress : a.toAddress;
                const net = netToAddress(verified, expectedAddr);
                if (net <= 0n)
                    throw new ValidationError('Verified tx is not a net inflow to the expected deposit address (outputs net of inputs already spent from it)');
                a = { ...a, receivedAmount: bigintToDecimalString(net), toAddress: expectedAddr };
            }
            if (a.confirmations < required) {
                await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.CONFIRMING, receivedAmount: new Prisma.Decimal(a.receivedAmount), txHash: a.txHash, confirmations: a.confirmations, explorerUrl: explorerTxUrl(a.network, a.txHash) } });
                return { confirming: true, intent };
            }
            if (intent.kind === 'POOL') {
                const { resolvePoolDenomination } = await import('../utils/poolMath.mjs');
                // expectedAmount is the intent's TAGGED exact amount (denomination
                // + capped asset-scaled tag, unique per intent): only an exact match
                // credits this intent. The minted note is the intent's OWN stored
                // denomination (DepositIntent.denomination, written at creation) —
                // NEVER the first configured denomination within 1 unit below the
                // received amount: BTC/ETH/SOL/BNB/XMR denominations sit <1 apart,
                // so first-match minted 0.001 BTC for a 0.1 BTC deposit (and 0.01 ETH
                // for 1 ETH, 0.1 SOL for 1 SOL). Legacy intents without a stored
                // denomination resolve only when unambiguous, else fail closed below.
                const resolved = resolvePoolDenomination(intent, a.receivedAmount, poolDenominations(a.network, a.asset));
                if (resolved) {
                    return creditPoolDepositTx(tx, { intentId: intent.id, userId: a.userId, txHash: a.txHash, network: a.network, asset: a.asset, receivedAmount: resolved.denomination, confirmations: a.confirmations });
                }
                // NO fallback to a TOPUP intent: the pool intent's tagged exact
                // amount did not match this transfer, so the transfer is not this
                // user's pool deposit. Re-targeting another open intent here let
                // anyone claim another user's public sweep tx (destination = the
                // shared pool address, amount != the attacker's tagged ask) as a
                // top-up credit. Fail closed instead.
                await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.FAILED, receivedAmount: new Prisma.Decimal(a.receivedAmount), txHash: a.txHash, confirmations: a.confirmations, failureReason: 'Pool deposit amount does not match this intent\'s tagged exact amount; not credited (no fallback to top-up)' } });
                return { rejected: true, reason: 'wrong pool denomination' };
            }
            const snapOrder = intent.orderId ? await tx.order.findUnique({ where: { id: intent.orderId }, select: { fiatPriceSnapshot: true } }) : null;
            // Top-up BALANCE credit is NOT an escrow release: no platform fee is
            // taken at credit time (the fee applies when escrow is later released).
            // Computing a tiered release fee here threw for every plain top-up
            // (no order => no fiatPriceSnapshot), so wallet top-ups never credited.
            // Only an order-bound intent needs the snapshot; fail closed there.
            const fee = intent.orderId ? tieredReleaseFee(a.receivedAmount, snapOrder?.fiatPriceSnapshot) : '0';
            try {
                await ledger(tx, { userId: a.userId, type: LedgerEntryType.DEPOSIT_CREDIT, account: 'user:' + a.userId + ':available', counter: 'deposit:' + a.txHash, amount: a.receivedAmount, asset: a.asset, network: a.network, txRef: a.txHash, idem: 'deposit:' + a.network + ':' + a.txHash, memo: 'top-up credit (server-verified)' });
            }
            catch (e) {
                // Unique violation on idempotencyKey = concurrent worker already credited this tx
                if ((e as { code?: string })?.code === 'P2002')
                    return { duplicate: true };
                throw e;
            }
            await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.CREDITED, receivedAmount: new Prisma.Decimal(a.receivedAmount), txHash: a.txHash, confirmations: a.confirmations, requiredConfirmations: required, explorerUrl: explorerTxUrl(a.network, a.txHash), creditedAt: new Date(), feeAmount: new Prisma.Decimal(fee) } });
            await auditLog(tx, { actorId: a.userId, action: 'DEPOSIT_CREDIT_TOPUP', entityType: 'DepositIntent', entityId: intent.id, userId: a.userId, amount: a.receivedAmount, asset: a.asset, network: a.network, details: { txHash: a.txHash } });
            return { credited: true, intent };
        });
    }
    async fundOrderFromBalance(orderId: string, actor: Actor) {
        walletService.assertEscrowAvailable();
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        if (actor.id !== order.sellerId)
            throw new ForbiddenError('Seller funds escrow from balance');
        if (order.status !== OrderStatus.AWAITING_DEPOSIT)
            throw new ValidationError('Order not awaiting deposit');
        if (!order.escrowNetwork || !order.escrowAsset || !order.expectedCryptoAmount)
            throw new ValidationError('Escrow terms not set');
        // Buyer must have agreed to THESE terms (defense in depth: status is
        // only AWAITING_DEPOSIT after accept, but legacy/manufactured rows
        // carrying seller-only terms must never lock funds).
        assertBuyerAgreedToTerms(order);
        const net = order.escrowNetwork;
        const asset = order.escrowAsset;
        const amt = order.expectedCryptoAmount.toString();
        // Balance check + lock must be atomic: checking outside the tx lets a
        // concurrent withdrawal (or a second fund) spend the same balance twice.
        // Shared wallet row lock FIRST (lockWalletAccountTx: SELECT FOR UPDATE + version bump), same lock pool.fundFromBalance takes, BEFORE the balance read, so the two debit paths cannot both spend one snapshot. Serializable kept as belt-and-braces.
        await this.ensureWalletAccount(order.sellerId);
        return serializableRetry(async (tx) => {
            await lockWalletAccountTx(tx, order.sellerId);
            // In-tx read (through the tx client, not the global client) so concurrent
            // withdrawal/fund attempts serialize against this snapshot.
            const balBig = await ledgerBalanceBigInt(tx, { userId: order.sellerId, asset, network: net });
            if (balBig < parseDecimalToBigInt(amt))
                throw new ValidationError('Insufficient preloaded balance: have ' + bigintToDecimalString(balBig) + ' need ' + amt);
            await ledger(tx, { orderId, userId: order.sellerId, type: LedgerEntryType.ESCROW_LOCK, account: 'escrow:' + orderId, counter: 'user:' + order.sellerId + ':available', amount: amt, asset, network: net, txRef: 'balance_lock_' + orderId, idem: 'lock-balance:' + orderId, memo: 'funded from preloaded balance (escrow-side record)' });
            await ledger(tx, { orderId, userId: order.sellerId, type: LedgerEntryType.ESCROW_LOCK, account: 'user:' + order.sellerId + ':available', counter: 'escrow:' + orderId, amount: amt, asset, network: net, txRef: 'balance_lock_' + orderId, idem: 'lock-balance-debit:' + orderId, memo: 'seller available debited into escrow (balance-funded lock)' });
            await bump(tx, orderId, order.status, { status: OrderStatus.CRYPTO_LOCKED, lockedAmount: new Prisma.Decimal(amt), lockedTxHash: 'balance_lock_' + orderId, fiatExpiresAt: new Date(Date.now() + env.FIAT_EXPIRY_MINUTES * 60000) });
            return tx.order.findUniqueOrThrow({ where: { id: orderId } });
        });
    }
    async requestWithdrawal(userId: string, input: any) {
        walletService.assertAssetOnNetwork(input.network, input.asset);
        if (!isValidAddressForNetwork(input.network, input.toAddress))
            throw new ValidationError('Invalid destination address for ' + input.network);
        if (input.network === Network.ETHEREUM || input.network === Network.BSC || input.network === Network.SEPOLIA)
            input = { ...input, toAddress: normalizeEvmAddress(input.toAddress) };
        await this.ensureWalletAccount(userId);
        const userRow = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { isBanned: true, bannedUntil: true } });
        if (userRow.isBanned || (userRow.bannedUntil && userRow.bannedUntil > new Date()))
            throw new ForbiddenError('Account is banned');
        screenAddress(input.network, input.toAddress);
        const amtStr = input.amount;
        const amtBig = parseDecimalToBigInt(amtStr);
        // MIXED BY DEFAULT (Tornado-style): every balance withdrawal decomposes
        // into the standard fixed pool denominations, sweeps user -> shared pool
        // hot wallet, and exits as identical fixed-amount payouts shuffled in an
        // epoch. There is NO direct-send path from the user's own address for
        // arbitrary amounts. A sub-smallest-denomination remainder is rejected
        // outright -- never sent as a unique fingerprinting amount, never silently
        // dropped.
        const denoms = poolDenominations(input.network, input.asset);
        if (!denoms.length)
            throw new ValidationError('Mixed withdrawals are not configured for ' + input.network + '/' + input.asset + ' (no fixed pool denominations)');
        let breakdown;
        try {
            breakdown = decomposeAmount(amtStr, denoms);
        }
        catch (err) {
            throw new ValidationError(err instanceof Error ? err.message : String(err));
        }
        // Bound the fan-out: one note + two ledger rows per part, all inside a
        // single serializable transaction. A large fan-out made that transaction
        // time out and retry-storm; cap near 50 (WITHDRAWAL_MAX_MIXED_PARTS) and
        // reject BEFORE expanding arrays.
        const maxMixedParts = env.WITHDRAWAL_MAX_MIXED_PARTS;
        if (breakdown.parts.length > maxMixedParts)
            throw new ValidationError('Withdrawal amount decomposes into too many mixed parts (max ' + maxMixedParts + '); withdraw in smaller tranches');
        if (breakdown.remainder !== '0')
            throw new ValidationError('Mixed withdrawals must be an exact sum of fixed denominations (' + denoms.join(', ') + ' ' + input.asset + '); ' + breakdown.remainder + ' ' + input.asset + ' is below the smallest denomination and cannot be included. Withdraw ' + breakdown.total + ' minus the remainder, or top up so the amount is an exact denomination sum.');
        // Explicit pool network fee charged ON TOP of every fixed-denomination
        // part (disclosed at entry, same model as fundFromBalance / direct
        // deposits): each part debits denom + fee from the user's balance and
        // sweeps that full amount into the shared hot wallet, while the note
        // still mints the full denomination and the payout sends the FULL
        // denomination. Withdrawal.amount stays the requested sum of
        // denominations; the fee is an additional entry cost.
        const poolFee = poolNetworkFeeFor(input.asset, process.env);
        const partsFee = poolFee * BigInt(breakdown.parts.length);
        const totalDebit = amtBig + partsFee;
        // Serializable tx: duplicate check first (idempotent replays never burn a TOTP code),
        // then TOTP step-up verify (consume only after all checks pass), velocity caps,
        // balance re-check, debit ledger exactly once — all before any broadcast is attempted.
        return serializableRetry(async (tx) => {
            // Dedupe on the canonical Withdrawal.idempotencyKey (unique). Mixed
            // withdrawals write per-part ledger keys ('pool-fund:mixed-withdrawal:<id>:<i>'),
            // never a 'withdraw:<key>' entry, so a ledger lookup missed and the
            // same-key replay fell through to the unique constraint (error instead
            // of the original result — clients then retried with a fresh key).
            const existing = await tx.withdrawal.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
            if (existing) {
                if (existing.userId !== userId)
                    throw new ValidationError('idempotencyKey already used by another account');
                return { duplicate: true, withdrawal: existing };
            }
            const totp = await this.assertStepUpTx(tx, userId, input.totpCode, env.TOTP_STEP_UP_REQUIRED, 'Two-factor authentication (TOTP) is required before withdrawing funds');
            const acct = await tx.walletAccount.findUniqueOrThrow({ where: { userId } });
            if (acct.status !== 'ACTIVE')
                throw new ForbiddenError('Wallet account is not active');
            // Velocity: USD-DENOMINATED caps (raw coin-unit caps allowed 1,000 BTC
            // in one shot). Converted via ASSET_USD_PRICES_JSON; unpriced assets
            // fail closed. The rolling tally is USD across ALL assets in the
            // window; the legacy raw-unit fields are still updated for audit.
            const { checkWithdrawalCaps } = await import('../utils/withdrawalCaps.js');
            const now = new Date();
            const windowStart = acct.dailyWindowStart && now.getTime() - acct.dailyWindowStart.getTime() < 24 * 3600 * 1000 ? acct.dailyWindowStart : now;
            const dailySoFar = windowStart === acct.dailyWindowStart ? parseDecimalToBigInt(acct.dailyWithdrawn.toString()) : 0n;
            const usdWindowStart = acct.dailyUsdWindowStart && now.getTime() - acct.dailyUsdWindowStart.getTime() < 24 * 3600 * 1000 ? acct.dailyUsdWindowStart : now;
            const usdSoFar = usdWindowStart === acct.dailyUsdWindowStart ? parseDecimalToBigInt(acct.dailyWithdrawnUsd.toString()) : 0n;
            const capCheck = checkWithdrawalCaps({ asset: input.asset, amount: amtStr, dailyUsdSoFarScaled: usdSoFar });
            if (!capCheck.ok)
                throw new ValidationError(capCheck.reason || 'Withdrawal exceeds USD caps');
            const usdAmt = capCheck.usdValueScaled ?? 0n;
            const claimed = await tx.walletAccount.updateMany({
                where: { id: acct.id, version: acct.version, status: 'ACTIVE' },
                data: { version: { increment: 1 }, dailyWithdrawn: new Prisma.Decimal(bigintToDecimalString(dailySoFar + amtBig)), dailyWindowStart: windowStart, dailyWithdrawnUsd: new Prisma.Decimal(bigintToDecimalString(usdSoFar + usdAmt)), dailyUsdWindowStart: usdWindowStart },
            });
            if (claimed.count === 0)
                throw new ConflictError('Concurrent withdrawal - please retry');
            const _b = await ledgerBalanceBigInt(tx, { userId, asset: input.asset, network: input.network });
            if (_b < totalDebit)
                throw new ValidationError('Insufficient balance (in-transaction recheck): have ' + bigintToDecimalString(_b) + ' need ' + bigintToDecimalString(totalDebit) + ' (' + amtStr + ' ' + input.asset + ' withdrawal + ' + bigintToDecimalString(partsFee) + ' ' + input.asset + ' network fee for ' + breakdown.parts.length + ' part' + (breakdown.parts.length === 1 ? '' : 's') + ')');
            await this.consumeStepUpTx(tx, userId, totp);
            const { getPrivacySettingsWith, privacyNotBefore } = await import('./pool.service.js');
            const privW = await getPrivacySettingsWith(tx, userId, input.network, input.asset);
            const usePrivacyW = input.privacyMode ?? privW.enabled;
            const w = await tx.withdrawal.create({ data: { userId, walletAccountId: acct.id, network: input.network, asset: input.asset, amount: new Prisma.Decimal(amtStr), toAddress: input.toAddress, idempotencyKey: input.idempotencyKey, mixed: true, privacyMode: usePrivacyW && !privW.exempt, privacyReleaseAt: usePrivacyW ? privacyNotBefore({ ...privW, enabled: true }) : null } });
            // Mint one SWEEPING pool note per denomination part and debit the user
            // available balance per part (pool-fund:<withdrawalId>:<i>), crediting
            // the matching pool account -- exactly the fundFromBalance money model,
            // so the notes are non-spendable until each on-chain user -> pool sweep
            // lands (advanceMixedWithdrawal). No direct send is ever queued.
            // Batched: ONE createMany for notes, ONE createMany for ledger rows
            // (2 per part), and one aggregated balance delta per account -- instead
            // of 3 round-trips per part inside the serializable transaction.
            const { mintPoolNotesBatchTx } = await import('./pool.service.js');
            const userAccount = 'user:' + userId + ':available';
            const notes = await mintPoolNotesBatchTx(tx, breakdown.parts.map((denom: string, i: number) => ({ userId, network: input.network, asset: input.asset, denom, source: 'balance', fundKey: 'mixed-withdrawal:' + input.idempotencyKey + ':' + i, noteStatus: 'SWEEPING' })));
            const noteIds = notes.map((n) => n.id);
            const ledgerRows: any[] = [];
            const poolCredits = new Map<string, bigint>();
            for (let i = 0; i < notes.length; i++) {
                const denom = breakdown.parts[i]!;
                const noteId = notes[i]!.id;
                const partDebit = bigintToDecimalString(parseDecimalToBigInt(denom) + poolFee);
                const poolAcc = poolAccountName(input.network, input.asset, denom);
                ledgerRows.push({
                    id: randomUUID(), userId, entryType: LedgerEntryType.WITHDRAWAL, account: userAccount, counterAccount: 'pool-note:' + noteId,
                    amount: new Prisma.Decimal(partDebit), asset: input.asset, network: input.network, txRef: noteId,
                    idempotencyKey: 'pool-fund:mixed-withdrawal:' + w.id + ':' + i,
                    memo: 'mixed withdrawal: balance to pool note (denomination + explicit network fee; sweeping until coins reach pool hot wallet)',
                });
                ledgerRows.push({
                    id: randomUUID(), userId, entryType: LedgerEntryType.DEPOSIT_CREDIT, account: poolAcc, counterAccount: userAccount,
                    amount: new Prisma.Decimal(denom), asset: input.asset, network: input.network, txRef: noteId,
                    idempotencyKey: 'pool-fund-credit:mixed-withdrawal:' + w.id + ':' + i,
                    memo: 'pool credit from user balance (pending on-chain sweep user->pool)',
                });
                poolCredits.set(poolAcc, (poolCredits.get(poolAcc) ?? 0n) + parseDecimalToBigInt(denom));
            }
            await tx.escrowLedgerEntry.createMany({ data: ledgerRows });
            await applyLedgerBalanceDeltasTx(tx, [
                { account: userAccount, asset: input.asset, network: input.network, signedDeltaBig: -totalDebit },
                ...Array.from(poolCredits.entries()).map(([account, credit]) => ({ account, asset: input.asset as string, network: input.network as string, signedDeltaBig: credit })),
            ]);
            const firstEntryId = ledgerRows[0]?.id ?? null;
            await tx.withdrawal.update({ where: { id: w.id }, data: { ledgerRef: firstEntryId, mixingPoolNoteIds: noteIds } });
            await auditLog(tx, { actorId: userId, action: 'WITHDRAWAL_REQUESTED', entityType: 'Withdrawal', entityId: w.id, userId, ledgerEntryId: firstEntryId ?? undefined, amount: amtStr, asset: input.asset, network: input.network, details: { idempotencyKey: input.idempotencyKey, mixed: true, parts: breakdown.parts } });
            return { duplicate: false, withdrawal: { ...w, mixed: true, mixingPoolNoteIds: noteIds } };
        }).catch(async (e: any) => {
            // Concurrent same-key requests: the loser can hit the unique
            // Withdrawal.idempotencyKey constraint (or fail closed before the
            // in-tx check sees the winner). Return the winner's result instead
            // of surfacing a 409 that invites a fresh-key double withdrawal.
            if (e?.code === 'P2002') {
                const existing = await prisma.withdrawal.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
                if (existing) {
                    if (existing.userId !== userId)
                        throw new ValidationError('idempotencyKey already used by another account');
                    return { duplicate: true, withdrawal: existing };
                }
            }
            throw e;
        }).then(async (r) => {
            // Enqueue AFTER commit: a worker must never see an uncommitted row.
            // (serializableRetry result is the committed row; duplicate replays
            // also enqueue harmlessly -- advanceMixedWithdrawal is idempotent.)
            try {
                const jm = await import('./job.service.js');
                await jm.jobService.enqueue('ADVANCE_MIXED_WITHDRAWAL', { withdrawalId: r.withdrawal.id, network: r.withdrawal.network }, 'mixed-advance:' + r.withdrawal.id);
            }
            catch { }
            return r;
        });
    }
    /** Watcher entry: server-verify tx via ChainService, find owner+intent by address, credit once. */
    async handleScanTransfer(t: any) {
        // BTC: verify against the scanned address so multi-output txs credit exactly
        // what paid our address. Attribution starts from the exact destination address
        // row (per-user HD address; XMR per-user subaddress) — never from the amount.
        const verified = await chainService.verifyTx(t.network, t.txHash, t.asset, t.toAddress);
        if (verified.asset !== t.asset)
            throw new ValidationError('Asset mismatch on-chain');
        // Pool deposits land on the SHARED pool hot wallet, whose DepositAddress
        // row is owned by POOL_OWNER_ID ('__pool__') - there is no per-user
        // address to attribute from. Attribution is by the intent's UNIQUE
        // TAGGED exact amount (denomination + capped tag, see
        // PoolService.depositIntent): matchIncoming's exact-amount match can
        // only hit the intent that was actually paid for, never an earlier
        // never-paid intent squatting on the same denomination. Amounts
        // matching no open intent (plain untagged denominations included)
        // fail closed here.
        {
            const { POOL_OWNER_ID } = await import('./pool.service.js');
            const poolAddr = await prisma.depositAddress.findFirst({ where: { address: addressFilter(t.network, verified.toAddress), network: t.network, userId: POOL_OWNER_ID } });
            if (poolAddr) {
                const { matchIncoming } = await import('../utils/tierMatch.js');
                // Look the intent up by its UNIQUE tagged exact amount instead of
                // loading the oldest 100 open intents. Opening pool intents is
                // free: an attacker who created >100 open intents (or just 100
                // older ones) pushed a later honest intent out of the fetched
                // window, so its real deposit matched nothing and was refused
                // ("Pool deposit does not match any open pool intent").
                const now = new Date();
                const openPool = await prisma.depositIntent.findMany({ where: { network: t.network, asset: t.asset, kind: 'POOL', status: { in: [DepositStatus.PENDING, DepositStatus.CONFIRMING] }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], expectedAmount: new Prisma.Decimal(verified.receivedAmount) }, orderBy: { createdAt: 'asc' } });
                const matchedPool = matchIncoming(openPool, { network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, toAddress: verified.toAddress, addressOwnerUserId: '' });
                if (!matchedPool)
                    throw new ValidationError('Pool deposit does not match any open pool intent denomination');
                return this.creditTopUp({ userId: matchedPool.userId, txHash: verified.txHash, network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress, intentId: matchedPool.id });
            }
        }
        const addrRow = await prisma.depositAddress.findFirst({ where: { address: addressFilter(t.network, verified.toAddress), network: t.network } });
        // Resolve owner by exact address first; fall back to any address row for this user/network (shared-address model).
        const ownerRow = addrRow ?? await prisma.depositAddress.findFirst({ where: { address: addressFilter(t.network, verified.toAddress) } });
        const userId = ownerRow?.userId;
        if (!userId)
            throw new ValidationError('No deposit address owner for tx destination');
        const now = new Date();
        const commonWhere = { userId, network: t.network, asset: t.asset, status: { in: [DepositStatus.PENDING, DepositStatus.CONFIRMING] }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], ...(ownerRow ? { depositAddressId: ownerRow.id } : {}) };
        // Order-bound intents are looked up by EXACT expected amount (server
        // verified received amount, never the webhook hint) so the scanned
        // escrow deposit is routed to processVerifiedDeposit -> escrow lock
        // even though the watcher/job carries no orderId. Plain top-up intents
        // are fetched separately (bounded window) as the any-amount fallback.
        const [orderIntents, topupIntents] = await Promise.all([
            prisma.depositIntent.findMany({ where: { ...commonWhere, orderId: { not: null }, kind: { not: 'POOL' }, expectedAmount: new Prisma.Decimal(verified.receivedAmount) }, orderBy: { createdAt: 'asc' }, take: 100 }),
            prisma.depositIntent.findMany({ where: { ...commonWhere, orderId: null, kind: { not: 'POOL' } }, orderBy: { createdAt: 'asc' }, take: 100 }),
        ]);
        const intents = [...orderIntents, ...topupIntents];
        const { matchIncoming } = await import('../utils/tierMatch.js');
        if (t.orderId) {
            // Explicit order context: only the intent bound to THAT order. If it
            // has no open bound intent the deposit is not guessed into escrow or
            // a top-up (never fall through on amount coincidence).
            const om = matchIncoming(intents, { network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, toAddress: verified.toAddress, addressOwnerUserId: userId, intendedOrderId: t.orderId });
            if (om?.orderId)
                return this.processVerifiedDeposit({ orderId: om.orderId, txHash: verified.txHash, network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress });
            return null;
        }
        // No orderId hint: an ORDER-bound intent matching the received amount
        // exactly wins over plain top-ups, so automatically scanned escrow
        // deposits lock escrow. Otherwise the deposit credits the top-up intent.
        const matched = matchIncoming(intents, { network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, toAddress: verified.toAddress, addressOwnerUserId: userId });
        // (Mixer/POOL deposits never reach here: they land on the shared pool
        // address handled above. This per-user path is top-ups/orders only.)
        if (matched?.orderId)
            return this.processVerifiedDeposit({ orderId: matched.orderId, txHash: verified.txHash, network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress });
        return this.creditTopUp({ userId, txHash: verified.txHash, network: t.network, asset: t.asset, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress, intentId: matched?.id });
    }
    /**
     * Mark a withdrawal FAILED and reverse its claim debit exactly once
     * (idempotency key withdrawal-reversal:<id>, same key the reconciler uses),
     * restoring the rolling daily-withdrawn tally. Safe to call repeatedly.
     */
    async failWithdrawalWithReversal(withdrawalId: string, reason: any) {
        const w = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
        if (!w || w.status !== 'BROADCAST' || w.txHash)
            return; // only claimed-but-unsent rows
        await prisma.$transaction(async (tx) => {
            const already = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'withdrawal-reversal:' + w.id } });
            if (!already) {
                await ledger(tx, { userId: w.userId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + w.userId + ':available', counter: 'withdrawal:' + w.id, amount: w.amount.toString(), asset: w.asset, network: w.network, txRef: w.id, idem: 'withdrawal-reversal:' + w.id, memo: 'broadcast failure reversal of withdrawal debit: ' + reason.slice(0, 200) });
                const acct = await tx.walletAccount.findUnique({ where: { id: w.walletAccountId } });
                if (acct) {
                    const restored = parseDecimalToBigInt(acct.dailyWithdrawn.toString()) - parseDecimalToBigInt(w.amount.toString());
                    await tx.walletAccount.update({ where: { id: acct.id }, data: { dailyWithdrawn: new Prisma.Decimal(restored > 0n ? bigintToDecimalString(restored) : '0') } });
                }
            }
            await tx.withdrawal.update({ where: { id: w.id }, data: { status: 'FAILED', failureReason: reason } });
            await auditLog(tx, { actorId: 'system', actorRole: 'SYSTEM', action: 'WITHDRAWAL_FAILED_REVERSED', entityType: 'Withdrawal', entityId: w.id, userId: w.userId, amount: w.amount.toString(), asset: w.asset, network: w.network, details: { reason: reason.slice(0, 300), reversed: !already } });
        });
    }
    /** Broadcast one pending withdrawal from the owner's derived wallet (real signing). */
    async broadcastWithdrawal(withdrawalId: string) {
        // MIXED rows never direct-send: coins exit only via fixed-denomination
        // pool payouts broadcast from the shared hot wallet. Redirect to the
        // pool driver (idempotent sweep + payout claim + epoch trigger).
        const mw = await prisma.withdrawal.findUnique({ where: { id: withdrawalId }, select: { mixed: true } });
        if (mw?.mixed) {
            const { poolService } = await import('./pool.service.js');
            return poolService.advanceMixedWithdrawal(withdrawalId);
        }
        // CLAIM-FIRST pattern: never broadcast while the row is still PENDING.
        // 1) Atomically claim PENDING -> BROADCAST inside a short DB transaction.
        // 2) Broadcast OUTSIDE any DB transaction (never hold locks across RPC).
        // 3) Record txHash / CONFIRMED. If crash happens after (2) but before (3),
        //    a retry sees status=BROADCAST and will NOT re-send; reconciliation
        //    job can discover the on-chain tx later.
        const claimed = await serializableRetry(async (tx) => {
            const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } });
            if (!w)
                throw new NotFoundError('Withdrawal not found');
            if (w.status === 'CONFIRMED' && w.txHash)
                return { alreadyDone: true, withdrawal: w };
            if (w.status === 'BROADCAST' && w.txHash)
                return { alreadyDone: true, withdrawal: w };
            if (w.status === 'FAILED' || w.status === 'REJECTED')
                return { alreadyDone: true, withdrawal: w };
            if (w.txHash) {
                // Has hash but not CONFIRMED — try verify and upgrade
                return { alreadyDone: true, withdrawal: w, needsVerify: true };
            }
            if (w.status === 'BROADCAST' && !w.txHash) {
                // Already claimed by a previous attempt that crashed before recording hash.
                // Do NOT re-broadcast; return so caller/reconciler can handle.
                return { alreadyDone: true, withdrawal: w, stuckBroadcast: true };
            }
            if (w.mixed)
                throw new ValidationError('Mixed withdrawal must exit via the pool (advanceMixedWithdrawal), never a direct send');
            const updated = await tx.withdrawal.updateMany({
                where: { id: withdrawalId, status: 'PENDING' },
                data: { status: 'BROADCAST', broadcastClaimedAt: new Date(), broadcastAttempts: { increment: 1 } },
            });
            if (updated.count === 0)
                throw new ConflictError('Withdrawal already claimed or not PENDING');
            return { alreadyDone: false, withdrawal: w };
        });
        if (claimed.alreadyDone) {
            if (claimed.needsVerify && claimed.withdrawal.txHash) {
                const v = await chainService.verifyTx(claimed.withdrawal.network, claimed.withdrawal.txHash, claimed.withdrawal.asset).catch(() => null);
                if (v) {
                    const w = await prisma.withdrawal.update({ where: { id: withdrawalId }, data: { status: 'CONFIRMED' } });
                    return { duplicate: true, withdrawal: w };
                }
            }
            return { duplicate: true, withdrawal: claimed.withdrawal };
        }
        // Broadcast OUTSIDE the transaction
        let txHash;
        try {
            const sent = await walletService.providerRef.send({
                fromUserId: claimed.withdrawal.userId,
                network: claimed.withdrawal.network,
                asset: claimed.withdrawal.asset,
                amount: claimed.withdrawal.amount.toString(),
                toAddress: claimed.withdrawal.toAddress,
                correlationId: 'withdrawal_' + withdrawalId,
            });
            txHash = sent.txHash;
        }
        catch (err) {
            // A throw does NOT prove "definitely not sent": the signer/RPC call can
            // time out AFTER the tx landed on-chain. Reversing the debit here would
            // restore spendable balance for coins that already left, and a second
            // withdrawal (or pool note) would spend them again. So: discover first.
            //  - Found on-chain -> record it CONFIRMED; never reverse.
            //  - Positively not sent (discovery ran and found nothing, and the
            //    signer reports a definite no-broadcast failure) -> reverse once.
            //  - Discovery cannot prove either way (unsupported chain / RPC down)
            //    -> leave the row BROADCAST (debit stays claimed) for the
            //    reconciler; NEVER reverse on uncertainty.
            const reason = (err instanceof Error ? err.message : 'broadcast failed').slice(0, 500);
            // Definite pre-broadcast refusal (incl. insufficient funds): NO discovery
            // at all -- an older identical transfer must never "prove" this send.
            const definite = walletService.isDefiniteNoBroadcast(err);
            const discovered = definite ? null : await walletService.discoverOutgoingTx({
                userId: claimed.withdrawal.userId, network: claimed.withdrawal.network, asset: claimed.withdrawal.asset,
                amount: claimed.withdrawal.amount.toString(), toAddress: claimed.withdrawal.toAddress,
                after: claimed.withdrawal.broadcastClaimedAt ?? claimed.withdrawal.createdAt,
                correlationId: 'withdrawal_' + withdrawalId,
            }).catch(() => null);
            if (discovered) {
                const w = await prisma.withdrawal.update({ where: { id: withdrawalId }, data: { status: 'CONFIRMED', txHash: discovered } });
                await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'WITHDRAWAL_DISCOVERED_AFTER_ERROR', entityType: 'Withdrawal', entityId: withdrawalId, userId: claimed.withdrawal.userId, amount: claimed.withdrawal.amount.toString(), asset: claimed.withdrawal.asset, network: claimed.withdrawal.network, details: { txHash: discovered, sendError: reason.slice(0, 300) } }).catch(() => undefined);
                return { withdrawal: w };
            }
            if (definite) {
                // Signer positively refused before any broadcast (bad address, amount
                // over the signer ceiling, insufficient funds at sign time, ...):
                // reversing the claim debit exactly once is safe.
                await this.failWithdrawalWithReversal(withdrawalId, reason).catch(() => undefined);
            }
            else {
                // Unknown outcome: keep BROADCAST + debit claimed; reconciler retries
                // discovery. Throwing marks the job retryable (backoff), which is the
                // safe outcome -- a retry re-enters here, sees BROADCAST/no-hash, and
                // does NOT re-broadcast (claim-first), it only re-discovers.
                await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'WITHDRAWAL_BROADCAST_UNKNOWN', entityType: 'Withdrawal', entityId: withdrawalId, userId: claimed.withdrawal.userId, amount: claimed.withdrawal.amount.toString(), asset: claimed.withdrawal.asset, network: claimed.withdrawal.network, details: { reason: reason.slice(0, 300) } }).catch(() => undefined);
            }
            throw err;
        }
        const final = await prisma.withdrawal.update({
            where: { id: withdrawalId },
            data: { status: 'CONFIRMED', txHash },
        });
        return { withdrawal: final };
    }
    async settleBatch(actor: Actor, network: Network, asset: AssetCode, withdrawalIds: any, memo: any, totpCode: any) {
        if (!isStaff(actor))
            throw new ForbiddenError('Staff only');
        // Validate + claim inside tx first; broadcast OUTSIDE the tx (never hold a DB tx across RPC),
        // then record hashes. Each withdrawal pays from its owner's derived wallet (real signing).
        // Staff step-up: required when the staff account has TOTP enabled (no partial side effects).
        const claimed = await serializableRetry(async (tx) => {
            const totp = await this.assertStepUpTx(tx, actor.id, totpCode, true, 'Staff TOTP step-up is required for settlement batches (staff must have TOTP enrolled)');
            const batch = await tx.settlementBatch.create({ data: { network, asset, memo } });
            let total = 0n;
            let count = 0;
            const items = [];
            for (const wid of withdrawalIds) {
                const w0 = await tx.withdrawal.findFirst({ where: { id: wid } });
                if (w0?.mixed)
                    throw new ValidationError('Mixed withdrawals settle via the privacy pool epoch, not staff direct-send batches: ' + wid);
                const w = await tx.withdrawal.findFirst({ where: { id: wid, network, asset, status: 'PENDING', batchId: null } });
                if (!w)
                    throw new ValidationError('Withdrawal not settleable: ' + wid);
                total += parseDecimalToBigInt(w.amount.toString());
                count++;
                const broadcastClaimedAt = new Date();
                items.push({ id: w.id, userId: w.userId, amount: w.amount.toString(), toAddress: w.toAddress, broadcastClaimedAt });
                await tx.withdrawal.update({ where: { id: wid }, data: { status: 'BROADCAST', batchId: batch.id, broadcastClaimedAt, broadcastAttempts: { increment: 1 } } });
                await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'BATCH_WITHDRAWAL_CLAIM', entityType: 'Withdrawal', entityId: w.id, userId: w.userId, amount: w.amount.toString(), asset, network, details: { batchId: batch.id } });
            }
            await this.consumeStepUpTx(tx, actor.id, totp);
            await tx.settlementBatch.update({ where: { id: batch.id }, data: { totalAmount: new Prisma.Decimal(bigintToDecimalString(total)), itemCount: count, status: 'CLOSED' } });
            return { batchId: batch.id, items, total: bigintToDecimalString(total) };
        });
        let lastHash = '';
        let allOk = true;
        const failures = [];
        if (!env.SIGNER_ENABLED) {
            throw new ValidationError('Settlement broadcast requires SIGNER_ENABLED=true (real on-chain sends; use Sepolia for testnets)');
        }
        for (const it of claimed.items) {
            try {
                const sent = await walletService.providerRef.send({ fromUserId: it.userId, network, asset, amount: it.amount, toAddress: it.toAddress, correlationId: 'withdrawal_' + it.id });
                await prisma.withdrawal.update({ where: { id: it.id }, data: { status: 'CONFIRMED', txHash: sent.txHash } });
                lastHash = sent.txHash;
            }
            catch (err) {
                // Mirror broadcastWithdrawal: a throw does NOT prove "not sent" (the
                // signer/RPC call can time out AFTER the tx landed). Discover first;
                // reverse ONLY on a signer-definite pre-broadcast refusal. On an
                // unknown outcome leave the row BROADCAST with its debit claimed --
                // the batch stays OPEN and reconciliation re-discovers.
                const reason = (err instanceof Error ? err.message : 'send failed').slice(0, 500);
                const definite = walletService.isDefiniteNoBroadcast(err);
                const discovered = definite ? null : await walletService.discoverOutgoingTx({
                    userId: it.userId, network, asset, amount: it.amount, toAddress: it.toAddress, after: it.broadcastClaimedAt,
                    correlationId: 'withdrawal_' + it.id,
                }).catch(() => null);
                if (discovered) {
                    await prisma.withdrawal.update({ where: { id: it.id }, data: { status: 'CONFIRMED', txHash: discovered } });
                    lastHash = discovered;
                    await auditLog(prisma, { actorId: 'system', action: 'WITHDRAWAL_DISCOVERED_AFTER_ERROR', entityType: 'Withdrawal', entityId: it.id, userId: it.userId, amount: it.amount, asset, network, details: { txHash: discovered, sendError: reason.slice(0, 300) } }).catch(() => undefined);
                    continue;
                }
                allOk = false;
                if (walletService.isDefiniteNoBroadcast(err)) {
                    failures.push(it.id + ': ' + reason);
                    await this.failWithdrawalWithReversal(it.id, reason).catch(() => undefined);
                }
                else {
                    failures.push(it.id + ': broadcast outcome UNKNOWN (discovery inconclusive; not reversed): ' + reason);
                    await auditLog(prisma, { actorId: 'system', action: 'WITHDRAWAL_BROADCAST_UNKNOWN', entityType: 'Withdrawal', entityId: it.id, userId: it.userId, amount: it.amount, asset, network, details: { reason: reason.slice(0, 300) } }).catch(() => undefined);
                }
            }
        }
        await prisma.settlementBatch.update({ where: { id: claimed.batchId }, data: { status: allOk ? 'SETTLED' : 'OPEN', payoutTxHash: lastHash || null, ...(allOk ? {} : { memo: ((memo ?? '') + ' PARTIAL-FAIL: ' + failures.join('; ')).slice(0, 500) }) } });
        // Selective select (never an unbounded withdrawals include): a batch holds
        // at most batchSchema.max(100) withdrawals, so take:100 returns all
        // members the caller just settled without fetching unrelated columns.
        return prisma.settlementBatch.findUniqueOrThrow({ where: { id: claimed.batchId }, select: { id: true, network: true, asset: true, status: true, totalAmount: true, itemCount: true, payoutTxHash: true, memo: true, createdAt: true, updatedAt: true, withdrawals: { take: 100, orderBy: { createdAt: 'asc' }, select: STAFF_WITHDRAWAL_SELECT } } });
    }
    /** Staff batch list: explicit page/limit over batches, nested withdrawals
     * capped at STAFF_LIST_NESTED_CAP with a truncation flag (full members via
     * listSettlementBatchWithdrawals). Serialized per staff role. */
    async listSettlementBatches(actor: any, page: number, limit: number) {
        if (!isStaff(actor)) throw new ForbiddenError('Staff only');
        const { skip, take } = getPagination(page, limit);
        const [rows, total] = await Promise.all([
            prisma.settlementBatch.findMany({ skip, take, orderBy: { createdAt: 'desc' }, select: { id: true, network: true, asset: true, status: true, totalAmount: true, itemCount: true, payoutTxHash: true, memo: true, createdAt: true, updatedAt: true, withdrawals: { take: STAFF_LIST_NESTED_CAP, orderBy: { createdAt: 'asc' }, select: STAFF_WITHDRAWAL_SELECT } } }),
            prisma.settlementBatch.count(),
        ]);
        const data = rows.map((b) => serializeSettlementBatchForStaff(b as never, actor));
        return buildPaginatedResponse(stripForbiddenStaffFields(data, actor), total, page, limit);
    }
    /** One batch's withdrawals, paginated (the list view only previews them). */
    async listSettlementBatchWithdrawals(actor: any, batchId: string, page: number, limit: number) {
        if (!isStaff(actor)) throw new ForbiddenError('Staff only');
        const batch = await prisma.settlementBatch.findUnique({ where: { id: batchId }, select: { id: true } });
        if (!batch) throw new NotFoundError('Settlement batch not found');
        const { skip, take } = getPagination(page, limit);
        const where = { batchId };
        const [rows, total] = await Promise.all([
            prisma.withdrawal.findMany({ where, skip, take, orderBy: { createdAt: 'asc' }, select: STAFF_WITHDRAWAL_SELECT }),
            prisma.withdrawal.count({ where }),
        ]);
        const data = rows.map((w) => serializeWithdrawalForStaff(w as never, actor));
        return buildPaginatedResponse(stripForbiddenStaffFields(data, actor), total, page, limit);
    }
    // Seller PROPOSES escrow terms; the buyer must explicitly accept them
    // (acceptEscrowTerms) before any deposit intent exists or funds can lock.
    // Terms are bound to the listing: asset must be the listing asset (when
    // the listing names a tradable one) and amount must sit inside the
    // listing min/maxAmount band (when set). The seller alone can no longer
    // invent asset/network/amount.
    async setupOrder(orderId: string, actor: Actor, network: Network, asset: AssetCode, amount: any, payoutAddress: any) {
        walletService.assertEscrowAvailable();
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        const role = partyRole(order, actor);
        if (!role || role === 'staff')
            throw new ForbiddenError('Order party required');
        if (role !== 'seller')
            throw new ForbiddenError('Only the seller proposes escrow terms (must have funds to lock)');
        // Fresh proposal from ACCEPTED, or a re-proposal replacing unaccepted
        // terms while still ACCEPTED (buyer has not agreed yet).
        if (order.status !== OrderStatus.ACCEPTED)
            throw new ValidationError('Seller must approve the order (ACCEPTED) before escrow setup');
        walletService.assertAssetOnNetwork(network, asset);
        const amtBig = parseDecimalToBigInt(amount);
        if (amtBig <= 0n)
            throw new ValidationError('Amount must be positive');
        // --- Listing binding: terms must describe THIS listing, not seller whim ---
        const listing = await prisma.listing.findUnique({ where: { id: order.listingId } });
        if (!listing)
            throw new NotFoundError('Listing not found for order');
        if (listing.sellerId !== order.sellerId)
            throw new ValidationError('Listing seller does not match order seller');
        // Listing asset OTHER (=unspecified legacy) imposes no asset constraint;
        // any concrete listing asset MUST be the escrow asset.
        if (listing.asset && listing.asset !== AssetCode.OTHER && listing.asset !== asset)
            throw new ValidationError('Escrow asset ' + asset + ' does not match listing asset ' + listing.asset + '; seller cannot substitute a different asset at escrow setup');
        if (listing.minAmount != null && amtBig < parseDecimalToBigInt(listing.minAmount.toString()))
            throw new ValidationError('Escrow amount ' + amount + ' is below the listing minimum ' + listing.minAmount.toString() + ' ' + asset);
        if (listing.maxAmount != null && amtBig > parseDecimalToBigInt(listing.maxAmount.toString()))
            throw new ValidationError('Escrow amount ' + amount + ' exceeds the listing maximum ' + listing.maxAmount.toString() + ' ' + asset);
        const buyerPayout = payoutAddress ?? order.buyerPayoutAddress ?? undefined;
        if (buyerPayout && !isValidAddressForNetwork(network, buyerPayout))
            throw new ValidationError('Invalid buyer payout address for ' + network);
        // P2P model: fiat is exchanged OFF-platform between the two parties (coordinated in chat).
        return serializableRetry(async (tx) => {
            // Release destination must be the buyer's TOTP-gated preregistered payout address,
            // never an arbitrary address supplied by the seller at setup time.
            let resolvedPayout = buyerPayout;
            if (payoutAddress) {
                const prereg = await tx.payoutAddress.findFirst({ where: { userId: order.buyerId, network, asset, address: payoutAddress } });
                if (!prereg)
                    throw new ValidationError('Payout address must be preregistered by the buyer with TOTP step-up');
                resolvedPayout = prereg.address;
            }
            else if (!resolvedPayout) {
                const prereg = await tx.payoutAddress.findFirst({ where: { userId: order.buyerId, network, asset }, orderBy: { createdAt: 'desc' } });
                if (prereg)
                    resolvedPayout = prereg.address;
            }
            // PROPOSAL ONLY: order stays ACCEPTED, terms are recorded un-agreed,
            // and NO deposit intent / deposit address is created. Only the buyer's
            // explicit accept (acceptEscrowTerms) moves to AWAITING_DEPOSIT and
            // mints the intent. Prior agreement snapshot is cleared so a stale
            // accept can never cover new terms.
            await bump(tx, orderId, order.status, { status: OrderStatus.ACCEPTED, escrowNetwork: network, escrowAsset: asset, expectedCryptoAmount: new Prisma.Decimal(amount), fiatPriceSnapshot: listing.price, fiatCurrency: listing.currency, buyerPayoutAddress: resolvedPayout, buyerAgreedAt: null, buyerAgreedNetwork: null, buyerAgreedAsset: null, buyerAgreedAmount: null, depositExpiresAt: null });
            await tx.escrowDiscussion.upsert({ where: { orderId }, update: { destroyedAt: null }, create: { orderId, buyerId: order.buyerId, sellerId: order.sellerId } });
            const o = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
            await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'ESCROW_TERMS_PROPOSED', entityType: 'Order', entityId: orderId, userId: order.buyerId, orderId, amount, asset, network, details: { listingId: listing.id, listingAsset: listing.asset, listingPrice: listing.price.toString(), requiresBuyerAcceptance: true } });
            return { ...o, termsStatus: 'PROPOSED', requiresBuyerAcceptance: true, note: 'Seller proposed escrow terms; buyer must accept (POST /api/escrow/orders/:id/accept-terms) before any deposit can be made' };
        });
    }
    /**
     * Buyer explicitly agrees to the seller-proposed escrow terms. This is the
     * ONLY path that creates the deposit intent/address and moves the order to
     * AWAITING_DEPOSIT. Terms are re-validated against the listing at accept
     * time (the listing may have changed since proposal); the agreed terms are
     * snapshotted (buyerAgreed*) so later edits cannot alter what was accepted.
     * The buyer may instead decline via generic cancel (ACCEPTED -> CANCELLED).
     */
    async acceptEscrowTerms(orderId: string, actor: Actor, payoutAddress: any) {
        walletService.assertEscrowAvailable();
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        if (actor.id !== order.buyerId)
            throw new ForbiddenError('Only the buyer can accept the escrow terms');
        if (order.status !== OrderStatus.ACCEPTED)
            throw new ValidationError('Escrow terms can only be accepted while the order is ACCEPTED (status ' + order.status + ')');
        if (!order.escrowNetwork || !order.escrowAsset || !order.expectedCryptoAmount)
            throw new ValidationError('No escrow terms have been proposed by the seller yet');
        if (order.buyerAgreedAt)
            throw new ValidationError('Escrow terms already accepted for this order');
        const network = order.escrowNetwork;
        const asset = order.escrowAsset;
        const amount = order.expectedCryptoAmount.toString();
        walletService.assertAssetOnNetwork(network, asset);
        const listing = await prisma.listing.findUnique({ where: { id: order.listingId } });
        if (!listing)
            throw new NotFoundError('Listing not found for order');
        // Legacy orders created before the snapshot existed reach accept-terms
        // with fiatPriceSnapshot=null and would fail closed at release. Backfill
        // from the CURRENT listing price at acceptance time (when terms become
        // binding) if still null -- instead of ever treating crypto amount as USD.
        if (!order.fiatPriceSnapshot) {
            await prisma.order.update({ where: { id: orderId }, data: { fiatPriceSnapshot: listing.price, fiatCurrency: order.fiatCurrency ?? listing.currency } });
        }
        if (listing.asset && listing.asset !== AssetCode.OTHER && listing.asset !== asset)
            throw new ValidationError('Proposed escrow asset ' + asset + ' no longer matches listing asset ' + listing.asset + '; seller must re-propose matching terms');
        const amtBig = parseDecimalToBigInt(amount);
        if (listing.minAmount != null && amtBig < parseDecimalToBigInt(listing.minAmount.toString()))
            throw new ValidationError('Proposed escrow amount is below the listing minimum ' + listing.minAmount.toString() + ' ' + asset + '; seller must re-propose');
        if (listing.maxAmount != null && amtBig > parseDecimalToBigInt(listing.maxAmount.toString()))
            throw new ValidationError('Proposed escrow amount exceeds the listing maximum ' + listing.maxAmount.toString() + ' ' + asset + '; seller must re-propose');
        // Buyer's release destination must exist (preregistered, TOTP step-up)
        // BEFORE funds can lock; an explicit payoutAddress must match one.
        let resolvedPayout = payoutAddress ?? order.buyerPayoutAddress ?? undefined;
        if (payoutAddress) {
            const prereg = await prisma.payoutAddress.findFirst({ where: { userId: order.buyerId, network, asset, address: payoutAddress } });
            if (!prereg)
                throw new ValidationError('Payout address must be preregistered by the buyer with TOTP step-up');
            resolvedPayout = prereg.address;
        }
        else {
            const prereg = resolvedPayout
                ? await prisma.payoutAddress.findFirst({ where: { userId: order.buyerId, network, asset, address: resolvedPayout } })
                : await prisma.payoutAddress.findFirst({ where: { userId: order.buyerId, network, asset }, orderBy: { createdAt: 'desc' } });
            if (!prereg)
                throw new ValidationError('Buyer has no preregistered payout address for ' + network + '/' + asset + '; register one (TOTP step-up) before accepting escrow terms');
            resolvedPayout = prereg.address;
        }
        if (!isValidAddressForNetwork(network, resolvedPayout))
            throw new ValidationError('Invalid buyer payout address for ' + network);
        const addr = await walletService.getOrCreateDepositAddress(order.sellerId, network, asset);
        return serializableRetry(async (tx) => {
            const expiresAt = new Date(Date.now() + env.DEPOSIT_EXPIRY_MINUTES * 60000);
            await bump(tx, orderId, order.status, { status: OrderStatus.AWAITING_DEPOSIT, buyerPayoutAddress: resolvedPayout, buyerAgreedAt: new Date(), buyerAgreedNetwork: network, buyerAgreedAsset: asset, buyerAgreedAmount: new Prisma.Decimal(amount), depositExpiresAt: expiresAt });
            await tx.escrowDiscussion.upsert({ where: { orderId }, update: { destroyedAt: null }, create: { orderId, buyerId: order.buyerId, sellerId: order.sellerId } });
            const intent = await tx.depositIntent.create({ data: { orderId, userId: order.sellerId, depositAddressId: addr.id, network, asset, expectedAmount: new Prisma.Decimal(amount), requiredConfirmations: requiredConfirmations(network), expiresAt } });
            const o = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
            await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'ESCROW_TERMS_ACCEPTED', entityType: 'Order', entityId: orderId, userId: order.buyerId, orderId, amount: amount, asset, network, details: { listingId: listing.id, intentId: intent.id, buyerPayoutAddress: resolvedPayout } });
            return { ...o, termsStatus: 'ACCEPTED', depositAddress: addr.address, intentId: intent.id };
        });
    }
    // Payment-details methods removed entirely: the platform never custodies
    // bank/IBAN/fiat details. Parties exchange them off-platform; escrow only
    // locks crypto until the seller confirms receipt (confirmFiatReceived).
    async getDepositIntent(intentId: any, actor: Actor) {
        const i = await prisma.depositIntent.findUnique({ where: { id: intentId } });
        if (!i)
            throw new NotFoundError('Deposit intent not found');
        if (i.userId !== actor.id && !isStaff(actor)) {
            if (i.orderId) {
                const o = await prisma.order.findUnique({ where: { id: i.orderId } });
                if (!o || (o.buyerId !== actor.id && o.sellerId !== actor.id && !isStaff(actor)))
                    throw new ForbiddenError('Access denied');
            }
            else
                throw new ForbiddenError('Access denied');
        }
        return i;
    }
    /** Core credit path — called ONLY by verified webhook job processor. Idempotent via ledger unique key + intent txHash unique. */
    async processVerifiedDeposit(args: any) {
        const order = await prisma.order.findUnique({ where: { id: args.orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        // Unaccepted (seller-only) terms can never lock a deposit.
        assertBuyerAgreedToTerms(order);
        if (order.escrowNetwork && order.escrowNetwork !== args.network)
            throw new ValidationError('Wrong network deposit');
        if (order.escrowAsset && order.escrowAsset !== args.asset)
            throw new ValidationError('Wrong asset deposit');
        args = { ...args, txHash: normalizeTxHash(args.network, args.txHash) };
        const verified = await chainService.verifyTx(args.network, args.txHash, args.asset);
        if (verified.asset !== args.asset)
            throw new ValidationError('Asset mismatch on-chain');
        args = { ...args, txHash: verified.txHash, receivedAmount: verified.receivedAmount, confirmations: verified.confirmations, toAddress: verified.toAddress };
        const expected = order.expectedCryptoAmount?.toString() ?? '0';
        const required = order.escrowNetwork ? requiredConfirmations(order.escrowNetwork) : 0;
        let underpaid = isBelow(args.receivedAmount, expected);
        const nowExpired = order.depositExpiresAt && order.depositExpiresAt < new Date() && order.status === OrderStatus.AWAITING_DEPOSIT;
        // Fee-on-transfer: credit RECEIVED amount only.
        let fee = tieredReleaseFee(args.receivedAmount, order.fiatPriceSnapshot);
        return serializableCredit(async (tx) => {
            await assertNotPlatformOriginatedTransfer(tx, { network: args.network, txHash: args.txHash, verified });
            // intent dedupe: unique(network,txHash)
            const intent = await tx.depositIntent.findFirst({ where: { orderId: args.orderId, network: args.network } });
            if (!intent)
                throw new ValidationError('No deposit intent for order');
            const expectedAddress = intent.depositAddressId ? await tx.depositAddress.findUnique({ where: { id: intent.depositAddressId } }) : null;
            if (!expectedAddress || expectedAddress.network !== args.network || expectedAddress.asset !== args.asset)
                throw new ValidationError('Order escrow address/network/asset mismatch');
            // Multi-output txs: credit only the NET inflow to THIS order's escrow
            // address (outputs minus inputs spent from it, e.g. a self-spend's
            // change) and recompute underpayment against that figure.
            if (verified.outputs?.length || verified.inputs?.length) {
                const paid = netToAddress(verified, expectedAddress.address);
                if (paid <= 0n)
                    throw new ValidationError('Verified tx is not a net inflow to the order escrow address (change/self-spends net out)');
                args = { ...args, receivedAmount: bigintToDecimalString(paid), toAddress: expectedAddress.address };
                underpaid = isBelow(args.receivedAmount, expected);
                fee = tieredReleaseFee(args.receivedAmount, order.fiatPriceSnapshot);
            }
            else if (expectedAddress.address.toLowerCase() !== args.toAddress.toLowerCase()) {
                throw new ValidationError('Verified deposit recipient does not match the order escrow address');
            }
            const existingLedger = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'deposit:' + args.network + ':' + args.txHash } });
            if (existingLedger)
                return { duplicate: true, intent };
            if (await solanaCreditRecordedOnSiblingNetwork(tx, args.network, args.txHash))
                return { duplicate: true, intent };
            const explorer = explorerTxUrl(args.network, args.txHash);
            // A late deposit is NOT confiscated. The coins already sit on a
            // platform-held key; marking the intent EXPIRED without crediting would
            // strand them (a ledger balance is the only way the user can ever move
            // them). Instead the deposit is credited to the seller's AVAILABLE
            // balance as a top-up (change left for staff: refund to sender or net
            // against a fresh order), and the order itself is expired without
            // touching the listing. Only when the amount is too small to confirm
            // is it parked CONFIRMING (re-processed once confirmed) rather than
            // credited -- expiry never blocks crediting a confirmed deposit.
            if (nowExpired && args.confirmations >= required) {
                await ledger(tx, { orderId: args.orderId, userId: order.sellerId, type: LedgerEntryType.DEPOSIT_CREDIT, account: 'user:' + order.sellerId + ':available', counter: 'deposit:' + args.txHash, amount: args.receivedAmount, asset: args.asset, network: args.network, txRef: args.txHash, idem: 'deposit:' + args.network + ':' + args.txHash, balanceAfter: args.receivedAmount, memo: 'late deposit (order past depositExpiresAt) credited to seller available instead of escrow lock; coins were already on a platform key' });
                await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.CREDITED, receivedAmount: new Prisma.Decimal(args.receivedAmount), txHash: args.txHash, confirmations: args.confirmations, requiredConfirmations: required, explorerUrl: explorer, creditedAt: new Date(), feeAmount: new Prisma.Decimal(fee), failureReason: 'late deposit: order expired, credited to available balance (not escrow)' } });
                await tx.order.updateMany({ where: { id: args.orderId, status: OrderStatus.AWAITING_DEPOSIT }, data: { status: OrderStatus.EXPIRED } });
                await auditLog(tx, { actorId: order.sellerId, action: 'LATE_DEPOSIT_CREDITED_TOPUP', entityType: 'Order', entityId: args.orderId, userId: order.sellerId, orderId: args.orderId, amount: args.receivedAmount, asset: args.asset, network: args.network, details: { txHash: args.txHash, expiredAt: order.depositExpiresAt } });
                return { lateCredited: true, intent };
            }
            if (args.confirmations < required) {
                await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.CONFIRMING, receivedAmount: new Prisma.Decimal(args.receivedAmount), txHash: args.txHash, confirmations: args.confirmations, explorerUrl: explorer } });
                return { confirming: true, intent };
            }
            if (underpaid) {
                await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.UNDERPAID, receivedAmount: new Prisma.Decimal(args.receivedAmount), txHash: args.txHash, confirmations: args.confirmations, explorerUrl: explorer, feeAmount: new Prisma.Decimal(fee), failureReason: 'underpayment: received ' + args.receivedAmount + ' expected ' + expected } });
                return { underpaid: true, intent };
            }
            // credit + lock atomically, only from AWAITING_DEPOSIT
            if (order.status !== OrderStatus.AWAITING_DEPOSIT)
                throw new ValidationError('Order not awaiting deposit (status ' + order.status + ')');
            // Lock the deposit intent row to serialise concurrent credits for the same order
            await tx.$executeRaw `SELECT id FROM "DepositIntent" WHERE id = ${intent.id} FOR UPDATE`;
            const locked = await walletService.providerRef.lockToEscrow({ orderId: args.orderId, network: args.network, asset: args.asset, amount: args.receivedAmount, fromAddress: args.toAddress, depositTxHash: args.txHash });
            try {
                await ledger(tx, { orderId: args.orderId, userId: order.sellerId, type: LedgerEntryType.DEPOSIT_CREDIT, account: 'user:' + order.sellerId + ':available', counter: 'deposit:' + args.txHash, amount: args.receivedAmount, asset: args.asset, network: args.network, txRef: args.txHash, idem: 'deposit:' + args.network + ':' + args.txHash, balanceAfter: args.receivedAmount, memo: 'verified deposit credit (received amount)' });
            }
            catch (e) {
                if ((e as { code?: string })?.code === 'P2002')
                    return { duplicate: true, intent };
                throw e;
            }
            await ledger(tx, { orderId: args.orderId, userId: order.sellerId, type: LedgerEntryType.ESCROW_LOCK, account: 'escrow:' + args.orderId, counter: 'user:' + order.sellerId + ':available', amount: args.receivedAmount, asset: args.asset, network: args.network, txRef: locked.escrowTxHash, idem: 'lock:' + args.orderId + ':' + args.txHash, balanceAfter: args.receivedAmount, memo: 'crypto locked in escrow (escrow-side record)' });
            // Account-side debit of the seller's available balance (balances are
            // account-side only; the row above is the escrow-side record). Without
            // this the deposit credit would remain spendable while also locked.
            await ledger(tx, { orderId: args.orderId, userId: order.sellerId, type: LedgerEntryType.ESCROW_LOCK, account: 'user:' + order.sellerId + ':available', counter: 'escrow:' + args.orderId, amount: args.receivedAmount, asset: args.asset, network: args.network, txRef: locked.escrowTxHash, idem: 'lock-debit:' + args.orderId + ':' + args.txHash, memo: 'seller available debited into escrow lock' });
            // No deposit-time fee ledger entry: the platform fee (1%, max 2%) is charged
            // exactly once at release and broadcast to the platform fee wallet (see
            // broadcastReleaseOrRollback). intent.feeAmount below records it informationally.
            await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.CREDITED, receivedAmount: new Prisma.Decimal(args.receivedAmount), txHash: args.txHash, confirmations: args.confirmations, requiredConfirmations: required, explorerUrl: explorer, creditedAt: new Date(), feeAmount: new Prisma.Decimal(fee) } });
            await bump(tx, args.orderId, OrderStatus.AWAITING_DEPOSIT, { status: OrderStatus.CRYPTO_LOCKED, lockedAmount: new Prisma.Decimal(args.receivedAmount), lockedTxHash: locked.escrowTxHash, fiatExpiresAt: new Date(Date.now() + env.FIAT_EXPIRY_MINUTES * 60000) });
            await auditLog(tx, { actorId: order.sellerId, action: 'ESCROW_LOCK', entityType: 'Order', entityId: args.orderId, userId: order.sellerId, orderId: args.orderId, amount: args.receivedAmount, asset: args.asset, network: args.network, details: { txHash: args.txHash, expected } });
            return { credited: true, intent };
        });
    }
    async handleReorg(orderId: string, txHash: any) {
        const order = orderId ? await prisma.order.findUnique({ where: { id: orderId } }) : null;
        if (orderId && !order)
            throw new NotFoundError('Order not found');
        // Re-read the chain first: a webhook claim alone never reverses money.
        // If the tx still verifies on-chain this is a false reorg report -> no-op.
        // If verification fails (not found / reverted / insufficient confs),
        // proceed with the reversal below. RPC outages fail closed (throw,
        // job retries) rather than reversing on uncertainty.
        if (env.CHAIN_PROVIDER === 'real') {
            const intent0 = orderId ? (await prisma.depositIntent.findFirst({ where: { orderId, txHash } })
                ?? (await prisma.depositIntent.findMany({ where: { orderId } })).find((i) => { try {
                    return normalizeTxHash(i.network, txHash) === i.txHash;
                }
                catch {
                    return false;
                } })) : await prisma.depositIntent.findFirst({ where: { txHash, status: DepositStatus.CREDITED } });
            if (intent0 && intent0.status !== DepositStatus.REORGED) {
                try {
                    const v = await chainService.verifyTx(intent0.network, txHash, intent0.asset);
                    const req = requiredConfirmations(intent0.network);
                    if (v && v.confirmations >= req)
                        return { alreadyReorged: false, stillOnChain: true };
                }
                catch (e) {
                    // Outage FIRST (shared classifier: RPC_ERROR marker, RpcOutageError
                    // name, or a legacy plain "RPC HTTP ..." transport failure): fail
                    // closed and retry later. NEVER reverse on uncertainty — e.g. an
                    // Esplora 429 must never read as "BTC tx not found".
                    if (classifyVerifyFailure(e) !== 'missing')
                        throw e;
                }
            }
        }
        return prisma.$transaction(async (tx) => {
            const intent = orderId ? (await tx.depositIntent.findFirst({ where: { orderId, txHash } })
                ?? (await tx.depositIntent.findMany({ where: { orderId } })).find((i) => { try {
                    return normalizeTxHash(i.network, txHash) === i.txHash;
                }
                catch {
                    return false;
                } })) : await tx.depositIntent.findFirst({ where: { txHash, status: DepositStatus.CREDITED } });
            if (!intent)
                throw new NotFoundError('Deposit not found');
            if (intent.txHash)
                txHash = intent.txHash; // canonical stored form keys every reversal below
            if (intent.status === DepositStatus.REORGED)
                return { alreadyReorged: true };
            const amt = intent.receivedAmount?.toString() ?? '0';
            // Lock pair (DEPOSIT_CREDIT +amt account=user, ESCROW_LOCK -amt
            // account=user, ESCROW_LOCK escrow-side record) nets seller available
            // to 0 and the deposit has now vanished on-chain. Correcting requires
            // reversing BOTH user legs (+amt net): a REVERSAL (non-credit,
            // account=user, -amt) would net available to -amt, so instead book
            // ESCROW_REFUND (credit, account=user, +amt) against the lock debit
            // is wrong too -- the precise inverse is: REVERSAL account=user
            // counter=escrow for the lock-debit leg is ALSO wrong direction.
            // Netting proof: before reorg available = +amt(credit) -amt(lock-debit) = 0.
            // After vanishing deposit, the credit must be undone: book REVERSAL
            // account=user amount=amt (non-credit: -amt) AND ESCROW_REFUND
            // account=user amount=amt would cancel... The single correct entry:
            // ESCROW_REFUND is a credit (+amt) -- applied to the LOCK leg it
            // restores available to +amt, then a REVERSAL (-amt) removes the
            // phantom deposit credit. Both legs, exactly once each (idem keys).
            // Top-ups (no orderId) credited available directly: reverse that
            // credit explicitly (side-aware balance nets it out). Order deposits
            // credited available then locked it away, so the escrow-side zeroing
            // below is the only correct move there (seller available stays 0).
            // Branch by how this intent was actually credited:
            //  POOL: credited POOL account + minted UNSPENT note (user available untouched). Kill note + reverse pool account. Never debit user available.
            //  late deposit (orderId set, credited straight to seller available, NO lock legs): single REVERSAL on user available. Old generic order branch netted 0 and left phantom money with seller.
            //  locked order deposit (lock legs exist): existing 3-leg reversal below.
            //  plain top-up (no orderId): single REVERSAL (existing branch).
            const isPool = intent.kind === 'POOL';
            const hasLockLeg = intent.orderId ? !!(await tx.escrowLedgerEntry.findFirst({ where: { orderId: intent.orderId, entryType: LedgerEntryType.ESCROW_LOCK } })) : false;
            const isLateDeposit = !!intent.orderId && !isPool && !hasLockLeg;
            if (isPool) {
                const note = await tx.poolNote.findUnique({ where: { depositIntentId: intent.id } });
                if (note && note.status === 'SPENT')
                    throw new ValidationError('Pool note already SPENT for reorged deposit ' + txHash + '; staff must reconcile (note ' + note.id + ')');
                const noteAmt = note ? note.denomination.toString() : amt;
                await ledger(tx, { userId: intent.userId, type: LedgerEntryType.REVERSAL, account: poolAccountName(intent.network, intent.asset, noteAmt), counter: 'reorg:' + txHash, amount: noteAmt, asset: intent.asset, network: intent.network, txRef: txHash, idem: 'reorg-pool:' + txHash, memo: 'reorg reversal: pool deposit credit reversed (tx vanished on-chain), note killed' });
                if (note)
                    await tx.poolNote.update({ where: { id: note.id }, data: { status: 'SWEEP_FAILED' } });
            }
            else if (!intent.orderId || isLateDeposit) {
                await ledger(tx, { userId: intent.userId, type: LedgerEntryType.REVERSAL, account: 'user:' + intent.userId + ':available', counter: 'reorg:' + txHash, amount: amt, asset: intent.asset, network: intent.network, txRef: txHash, idem: isLateDeposit ? 'reorg-late:' + txHash : 'reorg-topup:' + txHash, memo: isLateDeposit ? 'reorg reversal: late-deposit credit to seller available reversed (tx vanished on-chain)' : 'reorg reversal: top-up credit reversed (tx vanished on-chain)' });
            }
            else {
                // Undo the phantom deposit credit (REVERSAL -amt on user) AND
                // restore the lock debit (ESCROW_REFUND +amt on user): net user
                // available change 0 relative to the pre-deposit state, escrow
                // side zeroed by the mirror REVERSAL on the escrow account.
                await ledger(tx, { orderId, userId: intent.userId, type: LedgerEntryType.REVERSAL, account: 'user:' + intent.userId + ':available', counter: 'deposit:' + txHash, amount: amt, asset: intent.asset, network: intent.network, txRef: txHash, idem: 'reorg-credit-reversal:' + txHash, memo: 'reorg reversal: phantom deposit credit undone' });
                await ledger(tx, { orderId, userId: intent.userId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + intent.userId + ':available', counter: 'escrow:' + orderId, amount: amt, asset: intent.asset, network: intent.network, txRef: txHash, idem: 'reorg-lock-restore:' + txHash, memo: 'reorg reversal: escrow lock debit restored to seller available' });
                await ledger(tx, { orderId, userId: intent.userId, type: LedgerEntryType.REVERSAL, account: 'escrow:' + orderId, counter: 'reorg:' + txHash, amount: amt, asset: intent.asset, network: intent.network, txRef: txHash, idem: 'reorg:' + orderId + ':' + txHash, memo: 'reorg reversal: deposit gone, escrow lock zeroed' });
            }
            await tx.depositIntent.update({ where: { id: intent.id }, data: { status: DepositStatus.REORGED, failureReason: 'reorged out' } });
            if (order && intent.orderId) {
                if (order.status === OrderStatus.CRYPTO_LOCKED || order.status === OrderStatus.FIAT_SENT)
                    await tx.order.update({ where: { id: orderId }, data: { reorgFlag: true, status: OrderStatus.AWAITING_DEPOSIT, lockedAmount: null, lockedTxHash: null } });
                else
                    await tx.order.update({ where: { id: orderId }, data: { reorgFlag: true } });
            }
            return { reorged: true };
        });
    }
    async markFiatSent(orderId: string, actor: Actor, input: any) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        if (actor.id !== order.buyerId)
            throw new ForbiddenError('Buyer marks fiat sent after crypto locked');
        if (order.status !== OrderStatus.CRYPTO_LOCKED)
            throw new ValidationError('Fiat can only be marked sent when CRYPTO_LOCKED (crypto locked, buyer now send the fiat)');
        // The buyer's fiat-sent claim (amount/reference/proof) is recorded as
        // evidence for the seller and for disputes ONLY. It never arms a timer
        // and never releases escrow by itself: coins move to the buyer solely
        // when the seller confirms receipt of the fiat (confirmFiatReceived)
        // or staff resolve a dispute in the buyer's favour.
        return prisma.$transaction(async (tx) => { await bump(tx, orderId, order.status, { status: OrderStatus.FIAT_SENT, fiatSentAmount: new Prisma.Decimal(input.amount.toString()), fiatReference: input.reference, fiatProofHash: input.proofHash, fiatSentAt: new Date(), autoReleaseAt: null }); return tx.order.findUniqueOrThrow({ where: { id: orderId } }); });
    }
    /** Idempotency keys for the next release claim attempt (retry suffix after a rolled-back claim). */
    async nextReleaseIdem(tx: any, orderId: string) {
        const reversals = await tx.escrowLedgerEntry.count({ where: { orderId, idempotencyKey: { startsWith: 'release-reversal:' } } });
        return reversals === 0
            ? { idem: 'release:' + orderId, feeIdem: 'release-fee:' + orderId }
            : { idem: `release:${orderId}:retry${reversals}`, feeIdem: `release-fee:${orderId}:retry${reversals}` };
    }
    /**
     * Roll back a release ledger claim after a broadcast failure that definitively did not
     * land on-chain (discovery checked first by caller): reverses buyer credit + fee and
     * restores the order to its pre-release status so the job/user can safely retry.
     * Ledger rows are never deleted; reversals are themselves idempotent per attempt.
     */
    async rollbackReleaseClaim(args: any) {
        await prisma.$transaction(async (tx) => {
            const reversals = await tx.escrowLedgerEntry.count({ where: { orderId: args.orderId, idempotencyKey: { startsWith: 'release-reversal:' } } });
            await ledger(tx, { orderId: args.orderId, userId: args.buyerId, type: LedgerEntryType.REVERSAL, account: 'escrow:' + args.orderId, counter: 'payout:' + args.orderId + ':external', amount: args.payoutAmt, asset: args.asset, network: args.network, txRef: 'release_reversal_' + args.orderId, idem: `release-reversal:${args.orderId}:${reversals}`, memo: 'release claim rollback after broadcast failure (mirrors the escrow-side claim row; buyer available was never credited): ' + args.reason.slice(0, 200) });
            if (parseDecimalToBigInt(args.feeStr) > 0n)
                await ledger(tx, { orderId: args.orderId, type: LedgerEntryType.ESCROW_REFUND, account: 'fees:escrow', counter: 'escrow:' + args.orderId, amount: args.feeStr, asset: args.asset, network: args.network, txRef: 'release_fee_reversal_' + args.orderId, idem: `release-fee-reversal:${args.orderId}:${reversals}`, memo: 'fee claim rollback after broadcast failure' });
            if (args.disputeId)
                await tx.dispute.update({ where: { id: args.disputeId }, data: { status: 'OPEN', resolution: null, resolvedById: null, resolvedAt: null } });
            await bump(tx, args.orderId, args.from, { status: args.to, releasedAt: null, releasedTxHash: null });
            await auditLog(tx, { actorId: args.sellerId, action: 'RELEASE_FAILED_ROLLBACK', entityType: 'Order', entityId: args.orderId, userId: args.buyerId, orderId: args.orderId, amount: args.payoutAmt, asset: args.asset, network: args.network, details: { reason: args.reason.slice(0, 300), restoredTo: args.to } });
        });
    }
    /**
     * Broadcast a claimed release. On failure: first try to discover the tx on-chain
     * (it may have landed despite a timeout); only if not found, roll the claim back
     * and throw a clear ValidationError. Re-broadcasts use the same signer correlationId
     * (`order_release_<orderId>`), so the signer itself is idempotent per order.
     */
    async broadcastReleaseOrRollback(args: any) {
        // Last-line screening before any release coins move (callers also screen
        // pre-claim so a blocked destination fails before ledger claims).
        screenAddress(args.network, args.toAddress);
        let payoutTxHash;
        try {
            const r = await walletService.providerRef.releaseEscrow({ orderId: args.orderId, sellerId: args.sellerId, network: args.network, asset: args.asset, amount: args.payoutAmt, toAddress: args.toAddress });
            payoutTxHash = r.releaseTxHash;
        }
        catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            // Discovery BEFORE any rollback decisions (and before any re-broadcast
            // on retry): the claim being rolled back here is exactly what makes a
            // retry broadcast again, so rolling back on "not found" alone -- on
            // chains where discovery cannot run at all -- double-pays whenever the
            // first tx actually landed. Fail closed instead:
            //  - discovered -> the payout landed; keep the claim, proceed as paid.
            //  - signer positively refused pre-broadcast -> safe to roll back.
            //  - otherwise (timeout/unknown, discovery unavailable) -> DO NOT roll
            //    back and DO NOT retry blindly: the order stays RELEASED (claimed)
            //    and the reconciler retries discovery / the signer-idempotent
            //    replay. Buyer is paid at most once either way.
            const definite = walletService.isDefiniteNoBroadcast(e);
            const discovered = definite ? null : await walletService.discoverOutgoingTx({ userId: args.sellerId, network: args.network, asset: args.asset, amount: args.payoutAmt, toAddress: args.toAddress, after: new Date(Date.now() - 10 * 60 * 1000), correlationId: 'order_release_' + args.orderId }).catch(() => null);
            if (!discovered) {
                if (definite) {
                    await this.rollbackReleaseClaim({ orderId: args.orderId, from: args.from, to: args.to, buyerId: args.buyerId, sellerId: args.sellerId, asset: args.asset, network: args.network, payoutAmt: args.payoutAmt, feeStr: args.feeStr, reason, disputeId: args.disputeId }).catch(() => undefined);
                    throw new ValidationError('Release broadcast definitively did not send; ledger claim rolled back and order restored to ' + args.to + ' for safe retry: ' + reason.slice(0, 300));
                }
                await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'RELEASE_BROADCAST_UNKNOWN', entityType: 'Order', entityId: args.orderId, userId: args.buyerId, orderId: args.orderId, amount: args.payoutAmt, asset: args.asset, network: args.network, details: { reason: reason.slice(0, 300) } }).catch(() => undefined);
                throw new Error('Release broadcast outcome UNKNOWN (send error, on-chain discovery unavailable/inconclusive); claim KEPT and order left RELEASED for reconciliation discovery before any re-broadcast -- refusing to roll back into a blind retry: ' + reason.slice(0, 240));
            }
            payoutTxHash = discovered;
        }
        // Platform profit: broadcast the fee (1%, max 2%) from the seller wallet to the
        // hardcoded platform fee wallet. Runs AFTER the payout lands, with its own signer
        // correlationId (order_fee_<orderId>) so retries never double-pay the fee. If this
        // fails, the payout is already final: do NOT roll back — throw leaving the order
        // RELEASED so reconciliation retries the (idempotent) fee send.
        if (parseDecimalToBigInt(args.feeStr) > 0n) {
            const feeWallet = requirePlatformFeeWallet(args.network, args.asset);
            try {
                await walletService.providerRef.send({
                    fromUserId: args.sellerId, network: args.network, asset: args.asset, amount: args.feeStr, toAddress: feeWallet,
                    correlationId: 'order_fee_' + args.orderId,
                });
            }
            catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'PLATFORM_FEE_BROADCAST_FAILED', entityType: 'Order', entityId: args.orderId, userId: args.buyerId, orderId: args.orderId, amount: args.feeStr, asset: args.asset, network: args.network, details: { payoutTxHash, reason: reason.slice(0, 300) } }).catch(() => undefined);
                throw new Error('Payout landed (' + payoutTxHash + ') but platform fee broadcast failed; reconciliation will retry the fee send: ' + reason.slice(0, 200));
            }
            await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'PLATFORM_FEE_PAID', entityType: 'Order', entityId: args.orderId, userId: args.buyerId, orderId: args.orderId, amount: args.feeStr, asset: args.asset, network: args.network, details: { payoutTxHash, feeWallet } }).catch(() => undefined);
        }
        return payoutTxHash;
    }
    async confirmFiatReceived(orderId: string, actor: Actor, input: any) {
        walletService.assertEscrowAvailable();
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        if (actor.id !== order.sellerId)
            throw new ForbiddenError('Seller (crypto sender) confirms fiat receipt and releases escrow');
        if (order.status !== OrderStatus.FIAT_SENT)
            throw new ValidationError('Release only from FIAT_SENT');
        if (!order.escrowNetwork || !isValidAddressForNetwork(order.escrowNetwork, input.payoutAddress))
            throw new ValidationError('Invalid payout address for escrow network');
        const isEvmNetwork = order.escrowNetwork === Network.ETHEREUM || order.escrowNetwork === Network.BSC || order.escrowNetwork === Network.SEPOLIA;
        const payoutAddress = isEvmNetwork ? normalizeEvmAddress(input.payoutAddress) : input.payoutAddress;
        const expectedPayout = order.buyerPayoutAddress && isEvmNetwork ? normalizeEvmAddress(order.buyerPayoutAddress) : order.buyerPayoutAddress;
        if (payoutAddress !== expectedPayout)
            throw new ValidationError('Payout address must match buyer preregistered address');
        if (!order.escrowAsset || !order.escrowNetwork)
            throw new ValidationError('Escrow network/asset not set on order');
        const prereg = await prisma.payoutAddress.findFirst({ where: { userId: order.buyerId, network: order.escrowNetwork, asset: order.escrowAsset, address: payoutAddress } });
        if (!prereg)
            throw new ValidationError('Buyer payout address not preregistered/confirmed');
        screenAddress(order.escrowNetwork, payoutAddress);
        const grossAmt = await requireLockedEscrowAmount(prisma, order, 'release escrow');
        const feeStr = tieredReleaseFee(grossAmt, order.fiatPriceSnapshot);
        // Fee budgeting: the locked gross must cover payout + platform fee +
        // the gas of BOTH sends (a native send pays amount+gas from the same
        // balance; payoutAmt = gross - fee previously left zero for the payout
        // leg's gas and nothing for the fee leg -- the order then stuck in
        // RELEASED or rolled back). Reserve one gas unit per leg up front and
        // shrink the BUYER payout by the shortfall; if even a zero payout
        // cannot cover fee + 2 gas units, fail closed pre-claim.
        const { gasReserveFor } = await import('../utils/money.js');
        const grossBig = parseDecimalToBigInt(grossAmt);
        const feeBig = parseDecimalToBigInt(feeStr);
        const legGas = gasReserveFor(order.escrowAsset, process.env);
        const budgeted = grossBig - feeBig - legGas * 2n;
        if (budgeted < 0n)
            throw new ValidationError('Locked amount ' + grossAmt + ' ' + order.escrowAsset + ' cannot cover the platform fee plus network gas for the payout and fee sends; top up the escrow or resolve via dispute');
        const payoutAmt = bigintToDecimalString(budgeted);
        if (parseDecimalToBigInt(payoutAmt) <= 0n)
            throw new ValidationError('Net payout after platform fee must be positive');
        if (parseDecimalToBigInt(feeStr) > 0n)
            requirePlatformFeeWallet(order.escrowNetwork, order.escrowAsset);
        // Claim-before-broadcast + seller TOTP step-up (Part 7, behind TOTP_STEP_UP_ON_RELEASE).
        // TOTP is consumed inside this tx: if the claim rolls back (duplicate/conflict), the code is not burned.
        try {
            await prisma.$transaction(async (tx) => {
                await requireLockedEscrowAmount(tx, order, 'release escrow');
                const totp = await this.assertStepUpTx(tx, actor.id, input.totpCode, env.TOTP_STEP_UP_ON_RELEASE, 'Seller TOTP step-up is required to confirm fiat receipt and release escrow');
                const idem = await this.nextReleaseIdem(tx, orderId);
                await ledger(tx, { orderId, userId: order.buyerId, type: LedgerEntryType.ESCROW_RELEASE, account: 'escrow:' + orderId, counter: 'payout:' + orderId + ':external', amount: payoutAmt, asset: order.escrowAsset, network: order.escrowNetwork, txRef: 'release_claim_' + orderId, idem: idem.idem, memo: 'escrow release net of platform fee to buyer EXTERNAL payout address (claim before broadcast; deliberately NOT credited to buyer available — the on-chain broadcast IS the payment, crediting available too would double-pay)' });
                if (parseDecimalToBigInt(feeStr) > 0n)
                    await ledger(tx, { orderId, type: LedgerEntryType.FEE, account: 'fees:escrow', counter: 'escrow:' + orderId, amount: feeStr, asset: order.escrowAsset, network: order.escrowNetwork, txRef: 'release_fee_' + orderId, idem: idem.feeIdem, memo: 'platform fee deducted at release' });
                await this.consumeStepUpTx(tx, actor.id, totp);
                await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'RELEASE_CLAIMED', entityType: 'Order', entityId: orderId, userId: order.buyerId, orderId, amount: payoutAmt, asset: order.escrowAsset, network: order.escrowNetwork, details: { idem: idem.idem } });
                await bump(tx, orderId, order.status, { status: OrderStatus.RELEASED, releasedAt: new Date() });
            });
        }
        catch (e) {
            if ((e as { code?: string })?.code === 'P2002')
                throw new ConflictError('Escrow release already claimed for this order');
            throw e;
        }
        const releaseTxHash = await this.broadcastReleaseOrRollback({ orderId, sellerId: order.sellerId, buyerId: order.buyerId, network: order.escrowNetwork, asset: order.escrowAsset, payoutAmt, feeStr, toAddress: payoutAddress, from: OrderStatus.RELEASED, to: OrderStatus.FIAT_SENT });
        const release = { releaseTxHash };
        return prisma.$transaction(async (tx) => {
            // release already claimed (idem 'release:'+orderId) pre-broadcast; record actual tx hash only
            await tx.order.update({ where: { id: orderId }, data: { releasedTxHash: release.releaseTxHash } });
            await tx.listing.updateMany({ where: { id: order.listingId, status: 'ACTIVE' }, data: { status: 'SOLD', soldAt: new Date() } });
            await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.COMPLETED, completedAt: new Date() } });
            return tx.order.findUniqueOrThrow({ where: { id: orderId } });
        });
    }
    async openDispute(orderId: string, actor: Actor, input: any) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        const role = partyRole(order, actor);
        if (!role || role === 'staff')
            throw new ForbiddenError('Order party required');
        if (([OrderStatus.COMPLETED, OrderStatus.CANCELLED, OrderStatus.RELEASED, OrderStatus.EXPIRED] as OrderStatus[]).includes(order.status))
            throw new ValidationError('Cannot dispute terminal/completed order');
        const existing = await prisma.dispute.findFirst({ where: { orderId, status: 'OPEN' } });
        if (existing)
            throw new ConflictError('Dispute already open');
        return prisma.$transaction(async (tx) => {
            const prev = order.status;
            const disc = await tx.escrowDiscussion.findUnique({ where: { orderId } });
            const meta = await discussionStore.snapshotMeta(orderId) ?? (disc ? { discussionId: disc.id, participants: [order.buyerId, order.sellerId], messageCount: 0, createdAt: disc.createdAt.toISOString() } : null);
            const d = await tx.dispute.create({ data: { orderId, openedById: actor.id, reason: input.reason, details: input.details, discussionMeta: (meta ?? undefined) as Prisma.InputJsonValue | undefined } });
            if (disc)
                await tx.escrowDiscussion.update({ where: { orderId }, data: { breakGlassUntil: new Date(Date.now() + 24 * 3600000) } });
            await bump(tx, orderId, prev, { status: OrderStatus.DISPUTED });
            const dWithPrev = d as typeof d & { prevStatus?: OrderStatus };
            dWithPrev.prevStatus = prev;
            return dWithPrev;
        });
    }
    /**
     * Buyer submits fiat-payment proof DURING an open dispute. Proof is only
     * asked for once a dispute exists (typically the seller disputes receipt
     * of the fiat): the normal flow needs none because the seller's own
     * fiat-receipt confirmation is the release trigger, and the platform
     * already holds the seller's locked crypto in escrow either way.
     */
    async submitDisputeProof(orderId: string, actor: Actor, input: any) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        if (actor.id !== order.buyerId)
            throw new ForbiddenError('Only the buyer can submit fiat payment proof');
        const dispute = await prisma.dispute.findFirst({ where: { orderId, status: 'OPEN' } });
        if (!dispute)
            throw new ValidationError('No open dispute for this order; payment proof is only requested once a dispute is opened');
        return prisma.$transaction(async (tx) => {
            await tx.order.update({ where: { id: orderId }, data: { fiatProofHash: input.proofHash } });
            await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'DISPUTE_PROOF_SUBMITTED', entityType: 'Order', entityId: orderId, userId: order.buyerId, orderId, details: { disputeId: dispute.id } });
            return tx.order.findUniqueOrThrow({ where: { id: orderId } });
        });
    }
    async resolveDispute(disputeId: any, actor: Actor, input: any) {
        if (!isStaff(actor))
            throw new ForbiddenError('Staff only');
        const d = await prisma.dispute.findUnique({ where: { id: disputeId } });
        if (!d)
            throw new NotFoundError('Dispute not found');
        if (d.status !== 'OPEN')
            throw new ValidationError('Dispute already closed');
        const order = await prisma.order.findUnique({ where: { id: d.orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        // RECUSAL: staff may never resolve a dispute on their OWN order (buyer or
        // seller). A moderator who is a party could release funds to themselves;
        // another staff member must decide. Checked before any state change.
        if (actor.id === order.buyerId || actor.id === order.sellerId)
            throw new ForbiddenError('Staff cannot resolve a dispute on their own order; recuse and ask another staff member');
        if (order.status !== OrderStatus.DISPUTED)
            throw new ValidationError('Order is not in DISPUTED status');
        // Outcome is explicit and mandatory: there is no silent CANCEL, because
        // closing a dispute without moving the locked crypto strands it (ledger
        // says locked, staff sees closed). Staff must choose where funds go.
        const outcome = input.outcome;
        // RELEASE_TO_BUYER: same path as seller confirmFiatReceived (payout buyer).
        // REFUND_TO_SELLER: crypto stays on seller deposit address; unlock ledger only (no send).
        if (outcome === 'RELEASE_TO_BUYER') {
            // A dispute opened before any deposit locked has nothing to release.
            // Refuse clearly and point staff at REFUND_TO_SELLER (which closes the
            // dispute and cancels the unfunded order).
            const preLocked = order.lockedAmount?.toString();
            if (!preLocked || parseDecimalToBigInt(preLocked) <= 0n)
                throw new ValidationError('Cannot release to buyer: no crypto was ever locked for this order (the dispute was opened before funds were deposited). Resolve with outcome REFUND_TO_SELLER to close the dispute and cancel the unfunded order');
            if (!order.buyerPayoutAddress || !order.escrowNetwork || !order.escrowAsset) {
                throw new ValidationError('Cannot release: missing buyer payout address or escrow terms');
            }
            walletService.assertEscrowAvailable();
            const payoutAddress = order.buyerPayoutAddress;
            screenAddress(order.escrowNetwork, payoutAddress);
            // Dispute release requires the buyer's fiat payment proof on record
            // (asked for once the dispute opened; see submitDisputeProof).
            if (!order.fiatProofHash || order.fiatProofHash.trim().length < 8)
                throw new ValidationError('Cannot release to buyer: no fiat payment proof on record (proof is required once a dispute is opened) — ask the buyer to submit proof, or refund to seller');
            const grossAmt = await requireLockedEscrowAmount(prisma, order, 'release escrow funds to buyer', true);
            const feeStr = tieredReleaseFee(grossAmt, order.fiatPriceSnapshot);
            // Fee budgeting (mirrors confirmFiatReceived): payout shrinks by the
            // gas reserve for the payout + fee legs; fail closed pre-claim if the
            // locked gross cannot cover fee + both gas units.
            const { gasReserveFor } = await import('../utils/money.js');
            const grossBig = parseDecimalToBigInt(grossAmt);
            const feeBig2 = parseDecimalToBigInt(feeStr);
            const legGas = gasReserveFor(order.escrowAsset, process.env);
            const budgeted = grossBig - feeBig2 - legGas * 2n;
            if (budgeted < 0n)
                throw new ValidationError('Locked amount ' + grossAmt + ' ' + order.escrowAsset + ' cannot cover the platform fee plus network gas for the payout and fee sends; resolve via seller refund or top up');
            const payoutAmt = bigintToDecimalString(budgeted);
            if (parseDecimalToBigInt(payoutAmt) <= 0n)
                throw new ValidationError('Net payout after platform fee must be positive');
            if (parseDecimalToBigInt(feeStr) > 0n)
                requirePlatformFeeWallet(order.escrowNetwork, order.escrowAsset);
            await prisma.$transaction(async (tx) => {
                await requireLockedEscrowAmount(tx, order, 'release escrow funds to buyer', true);
                // Staff step-up: required when the staff account has TOTP enabled (Part 7).
                const totp = await this.assertStepUpTx(tx, actor.id, input.totpCode, true, 'Staff TOTP step-up is required for dispute release (staff must have TOTP enrolled)');
                const idem = await this.nextReleaseIdem(tx, order.id);
                await tx.dispute.update({ where: { id: disputeId }, data: { status: input.status, resolution: input.resolution, resolvedById: actor.id, resolvedAt: new Date() } });
                await tx.escrowDiscussion.updateMany({ where: { orderId: d.orderId }, data: { breakGlassUntil: null } });
                await ledger(tx, { orderId: order.id, userId: order.buyerId, type: LedgerEntryType.ESCROW_RELEASE, account: 'escrow:' + order.id, counter: 'payout:' + order.id + ':external', amount: payoutAmt, asset: order.escrowAsset, network: order.escrowNetwork, txRef: 'dispute_release_claim_' + order.id, idem: idem.idem, memo: 'dispute resolution release to buyer EXTERNAL payout address (claim before broadcast; deliberately NOT credited to buyer available — the on-chain broadcast IS the payment)' });
                if (parseDecimalToBigInt(feeStr) > 0n) {
                    await ledger(tx, { orderId: order.id, type: LedgerEntryType.FEE, account: 'fees:escrow', counter: 'escrow:' + order.id, amount: feeStr, asset: order.escrowAsset, network: order.escrowNetwork, txRef: 'dispute_release_fee_' + order.id, idem: idem.feeIdem, memo: 'platform fee at dispute release' });
                }
                await this.consumeStepUpTx(tx, actor.id, totp);
                await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'DISPUTE_RELEASE_CLAIMED', entityType: 'Dispute', entityId: disputeId, userId: order.buyerId, orderId: order.id, amount: payoutAmt, asset: order.escrowAsset, network: order.escrowNetwork, details: { idem: idem.idem } });
                await bump(tx, order.id, OrderStatus.DISPUTED, { status: OrderStatus.RELEASED, releasedAt: new Date() });
            });
            const releaseTxHash = await this.broadcastReleaseOrRollback({ orderId: order.id, sellerId: order.sellerId, buyerId: order.buyerId, network: order.escrowNetwork, asset: order.escrowAsset, payoutAmt, feeStr, toAddress: payoutAddress, from: OrderStatus.RELEASED, to: OrderStatus.DISPUTED, disputeId });
            const release = { releaseTxHash };
            return prisma.$transaction(async (tx) => {
                await tx.order.update({ where: { id: order.id }, data: { releasedTxHash: release.releaseTxHash, status: OrderStatus.COMPLETED, completedAt: new Date() } });
                await tx.listing.updateMany({ where: { id: order.listingId, status: 'ACTIVE' }, data: { status: 'SOLD', soldAt: new Date() } });
                return tx.dispute.findUniqueOrThrow({ where: { id: disputeId } });
            });
        }
        if (outcome === 'REFUND_TO_SELLER') {
            // Funds remain at seller deposit address (custodial). Close ledger lock; no broadcast needed.
            // A dispute opened BEFORE any deposit locked has nothing to refund:
            // REFUND_TO_SELLER then closes the dispute and cancels the unfunded
            // order with NO ledger entries and NO broadcast. Without this branch
            // such a dispute was wedged forever: RELEASE_TO_BUYER needs locked
            // funds, REFUND_TO_SELLER threw on unfunded orders, and cancelOrder
            // refuses DISPUTED orders.
            return prisma.$transaction(async (tx) => {
                // Staff TOTP step-up is MANDATORY for refunds too (was missing):
                // required=true fails closed when staff has not enrolled TOTP.
                const totpRefund = await this.assertStepUpTx(tx, actor.id, input.totpCode, true, 'Staff TOTP step-up is required for dispute refund (staff must have TOTP enrolled)');
                // Fresh in-tx read: a deposit may have locked (or the order moved)
                // between the pre-check above and this transaction.
                const fresh = await tx.order.findUnique({ where: { id: order.id } });
                if (!fresh || fresh.status !== OrderStatus.DISPUTED)
                    throw new ValidationError('Order is not in DISPUTED status');
                const freshLocked = fresh.lockedAmount?.toString();
                const hasLockedFunds = !!freshLocked && parseDecimalToBigInt(freshLocked) > 0n;
                if (!hasLockedFunds) {
                    // Fail closed on inconsistent books: never cancel an order that
                    // has an ESCROW_LOCK ledger entry even if lockedAmount is null —
                    // funds may really be locked and must be refunded.
                    const strayLock = await tx.escrowLedgerEntry.findFirst({ where: { orderId: fresh.id, entryType: LedgerEntryType.ESCROW_LOCK }, select: { id: true } });
                    if (strayLock)
                        throw new ValidationError('Cannot close dispute as unfunded: order ' + fresh.id + ' has an ESCROW_LOCK ledger entry but no lockedAmount; reconcile the escrow ledger before resolving');
                    await tx.dispute.update({ where: { id: disputeId }, data: { status: input.status, resolution: input.resolution, resolvedById: actor.id, resolvedAt: new Date() } });
                    await tx.escrowDiscussion.updateMany({ where: { orderId: d.orderId }, data: { breakGlassUntil: null } });
                    // Same cleanup as expiry: the payment window is over and no
                    // funds ever locked. Observed-but-unconfirmed (CONFIRMING)
                    // intents are left for the reconciler (nothing was credited).
                    await tx.depositIntent.updateMany({ where: { orderId: fresh.id, status: DepositStatus.PENDING }, data: { status: DepositStatus.EXPIRED, failureReason: 'order cancelled: unfunded dispute closed by staff (' + input.status + ')' } });
                    await this.consumeStepUpTx(tx, actor.id, totpRefund);
                    await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'DISPUTE_CLOSED_UNFUNDED', entityType: 'Dispute', entityId: disputeId, userId: fresh.buyerId, orderId: fresh.id, details: { status: input.status, resolution: input.resolution, note: 'no funds were locked; order cancelled without ledger movement' } });
                    await bump(tx, fresh.id, OrderStatus.DISPUTED, { status: OrderStatus.CANCELLED, lockedAmount: null, lockedTxHash: null });
                    return tx.dispute.findUniqueOrThrow({ where: { id: disputeId } });
                }
                // Refund ONLY actually-locked funds with a matching lock entry.
                const locked = await requireLockedEscrowAmount(tx, fresh, 'refund escrow funds to seller', true);
                if (!fresh.escrowAsset || !fresh.escrowNetwork)
                    throw new ValidationError('Cannot refund escrow funds: missing escrow network/asset on order ' + fresh.id);
                await tx.dispute.update({ where: { id: disputeId }, data: { status: input.status, resolution: input.resolution, resolvedById: actor.id, resolvedAt: new Date() } });
                await tx.escrowDiscussion.updateMany({ where: { orderId: d.orderId }, data: { breakGlassUntil: null } });
                // ESCROW_REFUND is a credit-type entry (see ledger.ts): refunding the
                // seller must ADD back the locked amount. (Was REVERSAL, which
                // subtracts and drove the seller balance to -locked.)
                await ledger(tx, { orderId: fresh.id, userId: fresh.sellerId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + fresh.sellerId + ':available', counter: 'escrow:' + fresh.id, amount: locked, asset: fresh.escrowAsset, network: fresh.escrowNetwork, txRef: 'dispute_refund_' + fresh.id, idem: 'dispute-refund:' + fresh.id, memo: 'dispute resolution refund to seller (custodial unlock)' });
                await this.consumeStepUpTx(tx, actor.id, totpRefund);
                await bump(tx, fresh.id, OrderStatus.DISPUTED, { status: OrderStatus.CANCELLED });
                return tx.dispute.findUniqueOrThrow({ where: { id: disputeId } });
            });
        }
        throw new ValidationError('Unsupported dispute outcome: ' + String(outcome));
    }
    /**
     * Cancel an unfinished order. Before fiat is claimed sent, cancelling a
     * CRYPTO_LOCKED order returns the locked amount to the seller: the funds
     * never left the seller's custodial deposit address, so this is a ledger
     * unlock (ESCROW_REFUND credit to seller available, idem
     * cancel-refund:<orderId>) — no broadcast and no platform fee.
     *
     * Once the buyer has marked FIAT_SENT, NEITHER party may cancel. Fiat
     * payment happens off-platform and is not verified by the chain, so a
     * seller-side cancel would let the seller keep both the fiat and the
     * crypto (coins never left the seller's address; nothing is broadcast on
     * cancel) and force the buyer into a dispute race. From FIAT_SENT only a
     * dispute can move the crypto — or the normal paths: seller
     * confirmFiatReceived release, or auto-release after the timer.
     */
    async cancelOrder(orderId: string, actor: Actor) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        const role = partyRole(order, actor);
        if (!role || role === 'staff')
            throw new ForbiddenError('Order party required to cancel');
        if (([OrderStatus.COMPLETED, OrderStatus.CANCELLED, OrderStatus.RELEASED, OrderStatus.EXPIRED] as OrderStatus[]).includes(order.status))
            throw new ValidationError('Terminal order');
        if (order.status === OrderStatus.DISPUTED)
            throw new ValidationError('Order is in dispute; staff resolution decides the outcome');
        if (order.status === OrderStatus.FIAT_SENT)
            throw new ValidationError('Order is FIAT_SENT: neither party can cancel after the buyer has marked fiat sent. If the fiat did not arrive, open a dispute — staff decides where the locked crypto goes');
        // Seller cannot cancel a CRYPTO_LOCKED order while the buyer's fiat window is open: the buyer may already have sent fiat (in flight) before clicking 'fiat sent'. Only the buyer may cancel in CRYPTO_LOCKED, or the seller after fiatExpiresAt passes.
        if (order.status === OrderStatus.CRYPTO_LOCKED && role === 'seller' && !(order.fiatExpiresAt && order.fiatExpiresAt < new Date()))
            throw new ValidationError('Seller cannot cancel a CRYPTO_LOCKED order before the fiat expiry timeout; only the buyer can cancel in CRYPTO_LOCKED, or the seller after fiatExpiresAt');
        const lockedAmt = (order.status === OrderStatus.CRYPTO_LOCKED) ? order.lockedAmount?.toString() : undefined;
        return prisma.$transaction(async (tx) => {
            // Re-check under the transaction: bump() below is status-conditional,
            // so a concurrent markFiatSent (CRYPTO_LOCKED -> FIAT_SENT) between the
            // read above and this tx makes the bump fail and rolls the refund back.
            // The fresh read keeps the FIAT_SENT refusal explicit either way.
            const fresh = await tx.order.findUnique({ where: { id: orderId } });
            if (fresh && fresh.status === OrderStatus.FIAT_SENT)
                throw new ValidationError('Order is FIAT_SENT: neither party can cancel after the buyer has marked fiat sent. If the fiat did not arrive, open a dispute — staff decides where the locked crypto goes');
            if (fresh && fresh.status === OrderStatus.CRYPTO_LOCKED && role === 'seller' && !(fresh.fiatExpiresAt && fresh.fiatExpiresAt < new Date()))
                throw new ValidationError('Seller cannot cancel a CRYPTO_LOCKED order before the fiat expiry timeout; only the buyer can cancel in CRYPTO_LOCKED, or the seller after fiatExpiresAt');
            // Refund only actually-locked funds (lockedAmount + matching lock
            // entry, re-read in-tx). Never the expected amount.
            const lockedAmtChecked = fresh?.status === OrderStatus.CRYPTO_LOCKED ? await requireLockedEscrowAmount(tx, fresh, 'refund escrow funds on cancel', true) : undefined;
            if (lockedAmt && lockedAmtChecked && order.escrowAsset && order.escrowNetwork) {
                await ledger(tx, { orderId, userId: order.sellerId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + order.sellerId + ':available', counter: 'escrow:' + orderId, amount: lockedAmtChecked, asset: order.escrowAsset, network: order.escrowNetwork, txRef: 'cancel_refund_' + orderId, idem: 'cancel-refund:' + orderId, memo: 'order cancelled before completion: locked crypto returned to seller' });
                await auditLog(tx, { actorId: actor.id, actorRole: actor.role, action: 'ORDER_CANCELLED_REFUND', entityType: 'Order', entityId: orderId, userId: order.sellerId, orderId, amount: lockedAmtChecked, asset: order.escrowAsset, network: order.escrowNetwork, details: { fromStatus: order.status } });
            }
            await bump(tx, orderId, order.status, { status: OrderStatus.CANCELLED, lockedAmount: null, lockedTxHash: null });
            return tx.order.findUniqueOrThrow({ where: { id: orderId } });
        });
    }
    async expireOrder(orderId: string) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            return null;
        const now = new Date();
        const shouldExpire = (order.status === OrderStatus.AWAITING_DEPOSIT && order.depositExpiresAt && order.depositExpiresAt < now) || (order.status === OrderStatus.AWAITING_PAYMENT_DETAILS && order.depositExpiresAt && order.depositExpiresAt < now);
        if (!shouldExpire)
            return order;
        return prisma.$transaction(async (tx) => { await bump(tx, orderId, order.status, { status: OrderStatus.EXPIRED }); await tx.depositIntent.updateMany({ where: { orderId, status: DepositStatus.PENDING }, data: { status: DepositStatus.EXPIRED } }); return tx.order.findUniqueOrThrow({ where: { id: orderId } }); });
    }
    /**
      const order=await prisma.order.findUnique({where:{id:orderId}}); if(!order) throw new NotFoundError('Order not found');
      const role=partyRole(order,actor); if(!role) throw new ForbiddenError('Access denied');
      const {skip,take}=getPagination(page,limit);
      const [data,total]=await Promise.all([prisma.escrowLedgerEntry.findMany({where:{orderId},skip,take,orderBy:{createdAt:'asc'}}),prisma.escrowLedgerEntry.count({where:{orderId}})]);
      return buildPaginatedResponse(data,total,page,limit);
    }
    async adminEscrowOverview(page:number,limit:number) {
      const {skip,take}=getPagination(page,limit);
      const [orders,total]=await Promise.all([prisma.order.findMany({where:{status:{in:[OrderStatus.AWAITING_DEPOSIT,OrderStatus.CRYPTO_LOCKED,OrderStatus.FIAT_SENT,OrderStatus.DISPUTED]}},skip,take,orderBy:{createdAt:'desc'},select:{id:true,status:true,escrowNetwork:true,escrowAsset:true,expectedCryptoAmount:true,lockedAmount:true,reorgFlag:true,createdAt:true}}),prisma.order.count({where:{status:{in:[OrderStatus.AWAITING_DEPOSIT,OrderStatus.CRYPTO_LOCKED,OrderStatus.FIAT_SENT,OrderStatus.DISPUTED]}}})]);
      return buildPaginatedResponse(orders,total,page,limit);
    }
  /**
   * Auto-release is DISABLED by policy: escrow releases to the buyer ONLY
   * when the seller confirms receipt of the fiat (confirmFiatReceived) —
   * never on a timer and never on buyer-supplied proof. Legacy FIAT_SENT
   * rows with an armed autoReleaseAt are left untouched for the
   * seller-confirm / dispute paths. Kept as a no-op so existing
   * AUTO_RELEASE_ESCROW jobs and the reconcile sweep stay harmless.
   */
    async autoReleaseOrder(orderId: string) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            return null;
        if (order.status !== OrderStatus.FIAT_SENT)
            return { skipped: true, reason: 'not FIAT_SENT' };
        return { skipped: true, reason: 'auto-release disabled: escrow releases only when the seller confirms receipt of the fiat' };
    }
    /**
     * Ledger entries for one order, oldest first, paginated. Party/staff only
     * (enforced via partyRole). This is the user-visible audit trail for escrow:
     * deposit credit, lock, release, fee, refund and reversal entries.
     */
    async ledgerForOrder(orderId: string, actor: Actor, page: number, limit: number) {
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order)
            throw new NotFoundError('Order not found');
        const role = partyRole(order, actor);
        if (!role)
            throw new ForbiddenError('Access denied');
        const { skip, take } = getPagination(page, limit);
        const [data, total] = await Promise.all([prisma.escrowLedgerEntry.findMany({ where: { orderId }, skip, take, orderBy: { createdAt: 'asc' } }), prisma.escrowLedgerEntry.count({ where: { orderId } })]);
        return buildPaginatedResponse(data, total, page, limit);
    }
    /** Staff overview: orders currently holding escrow (awaiting deposit/locked/fiat-sent/disputed). */
    async adminEscrowOverview(page: number, limit: number) {
        const { skip, take } = getPagination(page, limit);
        const [orders, total] = await Promise.all([prisma.order.findMany({ where: { status: { in: [OrderStatus.AWAITING_DEPOSIT, OrderStatus.CRYPTO_LOCKED, OrderStatus.FIAT_SENT, OrderStatus.DISPUTED] } }, skip, take, orderBy: { createdAt: 'desc' }, select: { id: true, status: true, escrowNetwork: true, escrowAsset: true, expectedCryptoAmount: true, lockedAmount: true, reorgFlag: true, createdAt: true } }), prisma.order.count({ where: { status: { in: [OrderStatus.AWAITING_DEPOSIT, OrderStatus.CRYPTO_LOCKED, OrderStatus.FIAT_SENT, OrderStatus.DISPUTED] } } })]);
        return buildPaginatedResponse(orders, total, page, limit);
    }
    /**
     * Reconciliation (worker, every RECONCILE_INTERVAL_SEC):
     * 1) Auto-release is disabled by policy (releases require the seller to
     *    confirm fiat receipt): FIAT_SENT rows are never timed-released here.
     * 2) Stranded release claims (RELEASED without txHash, e.g. crash between claim and
     *    broadcast): retry the signer-idempotent broadcast; on definitive failure roll back.
     * 3) Stuck BROADCAST withdrawals without txHash: discover on-chain first; if not found
     *    mark FAILED and reverse the ledger debit exactly once. Never re-broadcasts blindly.
     * 4) Stale CONFIRMING deposit intents -> FAILED (no credit was given).
     */
    /**
     * Reorg watcher sweep: re-verify every recently credited deposit tx
     * against the canonical chain. A tx that no longer resolves (reorged out,
     * reverted, or dropped below required confirmations) is reversed via
     * handleReorg (which re-reads the chain itself). RPC failures skip that
     * tx this sweep -- never reverse on uncertainty.
     */
    async sweepReorgedDeposits(limit: number = 100) {
        if (env.CHAIN_PROVIDER !== 'real')
            return { checked: 0, reorged: 0, skipped: 0 };
        const recent = await prisma.depositIntent.findMany({
            where: { status: DepositStatus.CREDITED, txHash: { not: null }, creditedAt: { gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) } },
            orderBy: { creditedAt: 'desc' }, take: limit,
        });
        let reorged = 0;
        let skipped = 0;
        for (const intent of recent) {
            try {
                const v = await chainService.verifyTx(intent.network, intent.txHash!, intent.asset);
                if (v.confirmations < requiredConfirmations(intent.network))
                    throw new Error('below required confirmations after reorg');
            }
            catch (e) {
                // Classify FIRST: an RPC outage / rate limit / transport failure is
                // uncertainty, never proof the deposit vanished. Only a definitive
                // on-chain absence (genuine 404 / reverted / failed tx) may reverse,
                // and handleReorg re-verifies independently before reversing.
                const cls = classifyVerifyFailure(e);
                if (cls === 'rpc-outage' || cls === 'unknown')
                    skipped++; // outage/uncertainty: never reverse
                else if (/below required/.test(String((e as { message?: string })?.message ?? '')) || cls === 'missing') {
                    try {
                        await this.handleReorg(intent.orderId ?? '', intent.txHash);
                        reorged++;
                    }
                    catch {
                        skipped++;
                    }
                }
                else
                    skipped++;
            }
        }
        return { checked: recent.length, reorged, skipped };
    }
    /**
     * Top-up / pool reorg entry point by intent id. MUST go through handleReorg:
     * it re-reads the chain and fails closed (throws) on any RPC outage /
     * rate-limit / unknown verifier error, reversing ONLY on a definitive
     * on-chain absence (genuine 404 / reverted / failed tx) or sub-threshold
     * confirmations. The previous body reversed the ledger unconditionally
     * with NO chain re-verification, so any future caller wiring a watcher
     * event here would reverse real deposits whenever the RPC hiccuped.
     * POOL intents are handled by handleReorg's pool branch (note killed +
     * pool-account reversal, user available never debited); plain top-ups hit
     * its single-REVERSAL branch; order-linked intents refuse here -- use
     * handleReorg(orderId, txHash) so the escrow lock legs unwind correctly.
     */
    async handleTopUpReorg(intentId: any, txHash: any) {
        const intent = await prisma.depositIntent.findUnique({ where: { id: intentId } });
        if (!intent || intent.status === DepositStatus.REORGED)
            return { alreadyReorged: true };
        if (intent.orderId)
            throw new ValidationError('handleTopUpReorg is for top-up/pool intents; use handleReorg(orderId, txHash) for order-linked deposits');
        // Canonical stored txHash keys every reversal (same rule as handleReorg).
        return this.handleReorg('', intent.txHash ?? txHash);
    }
    /**
     * Re-drive every CONFIRMING deposit intent from its durable DB row.
     *
     * A below-threshold deposit is parked CONFIRMING with its txHash stored,
     * and the EVM watcher then advances its block cursor past the deposit's
     * block — so no rescan will ever see it again. This sweep is the only
     * durable re-drive: it re-verifies the stored txHash against the chain
     * and routes it through the exact credit paths (creditTopUp, which also
     * handles POOL minting, or processVerifiedDeposit for order escrow), so
     * a deposit credits the moment confirmations reach the threshold.
     *
     * Fail-closed rules (utils/confirmingDeposit.ts):
     *  - tx verifies, confirmations >= required  -> credit, at ANY age
     *  - tx verifies, confirmations <  required  -> refresh counts, keep
     *  - tx definitively missing AND older than the per-network
     *    confirming timeout                      -> FAILED (terminal)
     *  - RPC outage / unknown verifier error, or a young missing tx
     *                                             -> keep CONFIRMING, retry
     *                                               next sweep. NEVER fail a
     *                                               deposit on uncertainty.
     * Idempotent: both credit paths dedupe on the ledger idempotency key and
     * the @@unique([network, txHash]) intent constraint, so racing the
     * watcher job, a manual claim, or a second worker cannot double-credit.
     */
    async sweepConfirmingDeposits(limit: number = 100) {
        const out = { checked: 0, credited: 0, kept: 0, failed: 0, skipped: 0 };
        if (env.CHAIN_PROVIDER !== 'real')
            return out;
        const rows = await prisma.depositIntent.findMany({
            where: { status: DepositStatus.CONFIRMING, txHash: { not: null } },
            orderBy: { updatedAt: 'asc' },
            take: limit,
        });
        out.checked = rows.length;
        for (const intent of rows) {
            const txHash = intent.txHash!;
            if (!txHash) continue;
            const required = requiredConfirmations(intent.network);
            const ageMinutes = (Date.now() - intent.updatedAt.getTime()) / 60000;
            const timeoutMinutes = confirmingTimeoutMinutes(intent.network);
            let verified = null;
            let outcome: ConfirmingVerifyOutcome = 'ok';
            try {
                const addr = intent.depositAddressId
                    ? (await prisma.depositAddress.findUnique({ where: { id: intent.depositAddressId }, select: { address: true } }))?.address
                    : undefined;
                verified = await chainService.verifyTx(intent.network, txHash, intent.asset, addr);
            }
            catch (e) {
                outcome = classifyVerifyFailure(e);
            }
            const decision = decideConfirmingRedrive({
                verified: outcome,
                confirmations: verified?.confirmations ?? 0,
                required,
                ageMinutes,
                timeoutMinutes,
            });
            try {
                if (decision === 'credit' && verified) {
                    if (intent.orderId) {
                        await this.processVerifiedDeposit({
                            orderId: intent.orderId, txHash: verified.txHash, network: intent.network,
                            asset: intent.asset, receivedAmount: verified.receivedAmount,
                            confirmations: verified.confirmations, toAddress: verified.toAddress,
                        });
                    }
                    else {
                        await this.creditTopUp({
                            userId: intent.userId, txHash: verified.txHash, network: intent.network,
                            asset: intent.asset, receivedAmount: verified.receivedAmount,
                            confirmations: verified.confirmations, toAddress: verified.toAddress,
                            intentId: intent.id,
                        });
                    }
                    out.credited++;
                }
                else if (decision === 'keep-confirming' && verified) {
                    // Refresh the observed counts so operators/UI see live progress;
                    // does not reset the FAILED clock beyond the verified-alive fact.
                    await prisma.depositIntent.update({
                        where: { id: intent.id },
                        data: { confirmations: verified.confirmations, receivedAmount: new Prisma.Decimal(verified.receivedAmount), explorerUrl: explorerTxUrl(intent.network, verified.txHash) },
                    });
                    out.kept++;
                }
                else if (decision === 'fail') {
                    // Guarded on still-CONFIRMING so a racing credit can never be
                    // overwritten by this terminal transition.
                    const failed = await prisma.depositIntent.updateMany({
                        where: { id: intent.id, status: DepositStatus.CONFIRMING },
                        data: { status: DepositStatus.FAILED, failureReason: 'reconciliation: deposit tx no longer verifiable on-chain after confirming timeout (' + timeoutMinutes + 'm, ' + intent.network + ')' },
                    });
                    if (failed.count === 1)
                        out.failed++;
                    else
                        out.skipped++;
                    await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'DEPOSIT_CONFIRMING_FAILED', entityType: 'DepositIntent', entityId: intent.id, userId: intent.userId, amount: intent.receivedAmount?.toString(), asset: intent.asset, network: intent.network, details: { txHash, ageMinutes: Math.round(ageMinutes), timeoutMinutes } }).catch(() => undefined);
                }
                else {
                    out.skipped++;
                }
            }
            catch {
                // Credit-path conflict (e.g. intent already credited by a racing
                // claim, or a transient DB serialization conflict): NEVER fail the
                // intent here. The ledger idempotency key makes the retry safe;
                // next sweep re-verifies and either credits or confirms the dup.
                out.skipped++;
            }
        }
        return out;
    }
    async reconcileStuck() {
        const results = { autoReleased: 0, stuckWithdrawals: 0, failedMarked: 0, staleIntents: 0, expiredIntents: 0, strandedReleases: 0, confirmingCredited: 0, confirmingKept: 0 };
        const stuckCutoff = new Date(Date.now() - env.RECONCILE_STUCK_MINUTES * 60 * 1000);
        // 0) Expire deposit intents whose payment window has passed. Nothing used
        // to move deposit intents to EXPIRED on time: POOL intents in particular
        // stayed PENDING forever, so their tagged amount kept holding a tag slot
        // and they accumulated without bound (the pool matcher then only ever
        // saw the oldest 100). Only PENDING rows are expired here: once a tx
        // was detected the intent is CONFIRMING/CREDITED and handled by the
        // confirming sweep (and late order deposits still credit via
        // processVerifiedDeposit, which keys on orderId, not intent status).
        const expiredIntents = await prisma.depositIntent.updateMany({
            where: { status: DepositStatus.PENDING, expiresAt: { lt: new Date() } },
            data: { status: DepositStatus.EXPIRED, failureReason: 'deposit window expired without a detected payment' },
        });
        results.expiredIntents = expiredIntents.count;
        // 1) Auto-release disabled by policy: no timed release sweep. FIAT_SENT
        // orders (including legacy rows with an armed autoReleaseAt) wait for
        // the seller's fiat-receipt confirmation or a dispute resolution.
        // 2) Stranded release claims: claimed (RELEASED) but no txHash recorded.
        const stranded = await prisma.order.findMany({
            where: { status: OrderStatus.RELEASED, releasedTxHash: null, releasedAt: { lt: stuckCutoff } },
            take: 50, orderBy: { releasedAt: 'asc' },
        });
        for (const o of stranded) {
            results.strandedReleases++;
            try {
                if (!o.escrowNetwork || !o.escrowAsset || !o.buyerPayoutAddress)
                    continue;
                if (!o.lockedAmount || parseDecimalToBigInt(o.lockedAmount.toString()) <= 0n)
                    continue;
                const grossAmt = o.lockedAmount.toString();
                const feeStr = tieredReleaseFee(grossAmt, o.fiatPriceSnapshot);
                // Mirror the claim-time budget (confirmFiatReceived / dispute
                // release): payout = gross - fee - 2 gas legs. Recomputing
                // gross - fee here would mismatch the amount the claim actually
                // booked and sent (and could leave the fee leg unfunded again).
                const { gasReserveFor } = await import('../utils/money.js');
                const legGasRec = gasReserveFor(o.escrowAsset, process.env);
                const budgetedRec = parseDecimalToBigInt(grossAmt) - parseDecimalToBigInt(feeStr) - legGasRec * 2n;
                if (budgetedRec <= 0n)
                    continue;
                const payoutAmt = bigintToDecimalString(budgetedRec);
                const dispute = await prisma.dispute.findFirst({ where: { orderId: o.id, status: { in: ['RESOLVED', 'REJECTED'] } }, orderBy: { resolvedAt: 'desc' } });
                const releaseTxHash = await this.broadcastReleaseOrRollback({
                    orderId: o.id, sellerId: o.sellerId, buyerId: o.buyerId, network: o.escrowNetwork, asset: o.escrowAsset,
                    payoutAmt, feeStr, toAddress: o.buyerPayoutAddress, from: OrderStatus.RELEASED, to: OrderStatus.FIAT_SENT,
                    disputeId: dispute?.id,
                });
                await prisma.$transaction(async (tx) => {
                    await tx.order.update({ where: { id: o.id }, data: { releasedTxHash: releaseTxHash, status: OrderStatus.COMPLETED, completedAt: new Date() } });
                    await tx.listing.updateMany({ where: { id: o.listingId, status: 'ACTIVE' }, data: { status: 'SOLD', soldAt: new Date() } });
                });
            }
            catch { /* rollback already applied by broadcastReleaseOrRollback; next sweep retries */ }
        }
        // 3a) Mixed withdrawals: re-drive sweep -> payout claim for any row
        // whose notes are still SWEEPING or payouts still QUEUED past the stuck
        // window. Idempotent; never direct-sends. (Payouts in an epoch are
        // handled by their BROADCAST_POOL_PAYOUT jobs / epoch sweeps.)
        const mixedStuck = await prisma.withdrawal.findMany({
            where: { mixed: true, status: { in: ['PENDING', 'BROADCAST'] }, updatedAt: { lt: stuckCutoff } },
            take: 50, orderBy: { createdAt: 'asc' },
        });
        for (const w of mixedStuck) {
            try {
                const { poolService } = await import('./pool.service.js');
                await poolService.advanceMixedWithdrawal(w.id);
            }
            catch { /* UNKNOWN sweeps stay claimed; next sweep retries discovery */ }
        }
        // 3) Stuck broadcasts with no txHash past the stuck window (legacy
        // direct-send rows only: mixed rows are handled above and must never
        // be discovery-reversed as if they were direct sends).
        const stuck = await prisma.withdrawal.findMany({
            where: { status: 'BROADCAST', txHash: null, mixed: false, updatedAt: { lt: stuckCutoff } },
            take: 50,
        });
        for (const w of stuck) {
            results.stuckWithdrawals++;
            const discovered = await walletService.discoverOutgoingTx({
                userId: w.userId, network: w.network, asset: w.asset, amount: w.amount.toString(), toAddress: w.toAddress,
                after: w.broadcastClaimedAt ?? w.createdAt,
                correlationId: 'withdrawal_' + w.id,
            }).catch(() => null);
            if (discovered) {
                await prisma.withdrawal.update({ where: { id: w.id }, data: { status: 'CONFIRMED', txHash: discovered } });
                continue;
            }
            // Discovery found nothing -- but "not found" is NOT "proven absent"
            // (RPC gaps, deep reorgs, scan limits). Reversing here restores
            // spendable balance for a tx that may have landed: the original
            // double-spend. Fail closed instead: leave the row BROADCAST with its
            // debit claimed, audit it, and let a later sweep (or an operator with
            // chain proof) resolve it. Only an explicit definite-no-broadcast
            // error recorded at broadcast time may auto-reverse -- and the
            // reconciler has no such proof, so it never reverses unattended.
            await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'WITHDRAWAL_STUCK_UNKNOWN', entityType: 'Withdrawal', entityId: w.id, userId: w.userId, amount: w.amount.toString(), asset: w.asset, network: w.network, details: { note: 'discovery inconclusive; debit KEPT claimed, row left BROADCAST for operator/discovery resolution (never auto-reverse)' } }).catch(() => undefined);
            continue;
            // Handler continues below (stale-intent sweep)
        }
        // 4) CONFIRMING intents: RE-DRIVE them from the DB row (the watcher
        // block cursor has already moved past these blocks, so rescanning can
        // never find them again) and credit as soon as the threshold is met.
        // An intent is FAILED only when the tx is definitively gone AND it is
        // older than the per-network confirming timeout — never on age alone
        // while the tx still verifies.
        const confirming = await this.sweepConfirmingDeposits(100);
        results.staleIntents = confirming.failed;
        results.confirmingCredited = confirming.credited;
        results.confirmingKept = confirming.kept;
        return results;
    }
}
