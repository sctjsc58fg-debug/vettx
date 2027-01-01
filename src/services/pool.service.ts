import { Network, AssetCode, Role, Prisma, LedgerEntryType, DepositStatus } from '@prisma/client';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { walletService, XMR_POOL_SUBADDRESS_INDEX } from './wallet.service.js';
import { chainService } from './chain.service.js';
import { sendFromUserWallet } from '../utils/signer.js';
import { lookupBroadcastRemote } from '../utils/signerClient.js';
import { poolDenominations, poolAccountName, requiredConfirmations, explorerTxUrl } from '../config/networks.js';
import { parseDecimalToBigInt, bigintToDecimalString, poolNetworkFeeFor } from '../utils/money.js';
import { canonicalAmount, amountsEqual, shuffleIds, debitExact, poolTagWindow, poolTagStep, poolUsableTagSlots, isPrivacyExempt, distinctUsers, privacyDelaySec } from '../utils/poolMath.mjs';
import { encryptField } from '../utils/cryptoField.js';
import { ledgerBalanceBigInt, lockWalletAccountTx, applyLedgerBalanceDeltaTx, ledgerSignedDeltaBigInt } from '../utils/ledger.js';
import { screenAddress } from '../utils/screen.js';
import { auditLog } from '../utils/audit.js';
import { isValidAddressForNetwork, normalizeEvmAddress } from '../utils/address.js';
import { decryptTotpSecret, verifyTotpCode } from '../utils/totp.js';
import { checkWithdrawalCaps, usdValueScaled } from '../utils/withdrawalCaps.js';
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from '../utils/errors.js';
import { getPagination, buildPaginatedResponse } from '../utils/pagination.js';
import { STAFF_POOL_PAYOUT_SELECT, STAFF_LIST_NESTED_CAP, serializeMixerBatchForStaff, serializePoolPayoutForStaff, stripForbiddenStaffFields } from '../utils/staffSerializers.js';
import { normalizeTxHash, solanaCreditRecordedOnSiblingNetwork } from '../utils/txHash.js';
import { assertNotPlatformOriginatedTransfer } from '../utils/transferOrigin.js';
type Actor = { id: string; role: Role };
const isStaff = (a: Actor) => a.role === Role.ADMIN || a.role === Role.MODERATOR;
export const POOL_OWNER_ID = '__pool__';
/** Cap on concurrently open (unexpired) pool deposit intents per user/network/asset.
 *  Opening intents is free and each one holds a unique tag slot for
 *  DEPOSIT_EXPIRY_MINUTES; without a cap one account could hoard the tag window
 *  (or flood the open-intent table) at no cost. */
export const MAX_OPEN_POOL_INTENTS_PER_USER = 10;
export function clampPrivacyRange(minSec: any, maxSec: any) {
    let lo = Math.max(0, Math.floor(Number(minSec) || 0));
    let hi = Math.max(lo, Math.floor(Number(maxSec) || lo));
    // Operator clamps: a user may narrow but never widen beyond the env ceiling.
    const envMax = Math.max(0, Math.floor(Number(env.PRIVACY_MAX_DELAY_SEC ?? 604800) || 604800));
    if (hi > envMax)
        hi = envMax;
    if (lo > hi)
        lo = hi;
    return { minDelaySec: lo, maxDelaySec: hi };
}
/**
 * Tx-aware privacy settings read. Callers already inside an interactive
 * transaction MUST use this with their tx client: the global prisma client
 * would check out a SECOND pool connection while the transaction still holds
 * its own, so concurrent withdrawals starve a small connection pool. There
 * are no global prisma calls left inside any transaction callback.
 */
export async function getPrivacySettingsWith(client: any, userId: any, network: any, asset: any) {
    const u = await client.user.findUnique({ where: { id: userId }, select: { privacyModeEnabled: true, privacyMinDelaySec: true, privacyMaxDelaySec: true } });
    const exempt = isPrivacyExempt(network, asset);
    if (!u || !u.privacyModeEnabled || exempt)
        return { enabled: false, minDelaySec: env.PRIVACY_MIN_DELAY_SEC, maxDelaySec: env.PRIVACY_MAX_DELAY_SEC, exempt };
    const { minDelaySec, maxDelaySec } = clampPrivacyRange(u.privacyMinDelaySec, u.privacyMaxDelaySec);
    return { enabled: true, minDelaySec, maxDelaySec, exempt: false };
}
export async function getPrivacySettings(userId: any, network: any, asset: any) {
    return getPrivacySettingsWith(prisma, userId, network, asset);
}
export async function setPrivacySettings(userId: any, input: any) {
    const range = clampPrivacyRange(input.minDelaySec ?? env.PRIVACY_MIN_DELAY_SEC, input.maxDelaySec ?? env.PRIVACY_MAX_DELAY_SEC);
    return prisma.user.update({ where: { id: userId }, data: { privacyModeEnabled: input.enabled, privacyMinDelaySec: range.minDelaySec, privacyMaxDelaySec: range.maxDelaySec }, select: { privacyModeEnabled: true, privacyMinDelaySec: true, privacyMaxDelaySec: true } });
}
/** Random not-before timestamp for a privacy-mode payout (null when off/exempt). */
export function privacyNotBefore(s: any, now: any = new Date()) {
    if (!s.enabled || s.exempt)
        return null;
    return new Date(now.getTime() + privacyDelaySec(s.minDelaySec, s.maxDelaySec) * 1000);
}
/**
 * Destination-address helper for privacy mode: validates and returns the
 * DIFFERENT exit address for a payout. The mixer design is asymmetric by
 * necessity: deposits MUST share one pool address (commingling = anonymity
 * set), but withdrawals must exit to per-user fresh destinations -- and
 * privacy mode additionally requires that destination to differ from the
 * user's own deposit address and from the shared pool address, so no
 * address reuse links deposit -> pool -> exit.
 */
export function assertPrivacyDestination(_network: any, _asset: any, toAddress: any, poolAddress: any, userDepositAddress: any) {
    const norm = (a: string | null | undefined) => (a == null ? null : a.trim().toLowerCase());
    const t = norm(toAddress);
    if (poolAddress && t === norm(poolAddress))
        throw new ValidationError('Privacy mode: withdrawal destination must not be the shared pool address');
    if (userDepositAddress && t === norm(userDepositAddress))
        throw new ValidationError('Privacy mode: withdrawal destination must differ from your own deposit address (address reuse links deposit -> withdrawal)');
}
/**
 * Bind the pool hot deposit address without ever stealing a user-owned row.
 * Previous code used upsert(..., update: { userId: POOL_OWNER_ID }) which
 * reassigned the first user's XMR subaddress 0 to the pool.
 */
async function bindPoolDepositAddress(network: any, asset: any, poolAddress: any, derivationIndex: any) {
    const existing = await prisma.depositAddress.findUnique({
        where: { network_address: { network, address: poolAddress } },
    });
    if (existing) {
        if (existing.userId !== POOL_OWNER_ID) {
            throw new ValidationError('Refusing to bind pool deposit address: ' +
                poolAddress +
                ' on ' +
                network +
                ' is already owned by userId=' +
                existing.userId +
                ' (derivationIndex=' +
                existing.derivationIndex +
                '). This is the XMR subaddress-0 collision: migrate that user to a new subaddress (index >= 1) before enabling the pool on MONERO.');
        }
        if (!existing.isActive || existing.derivationIndex !== derivationIndex) {
            return prisma.depositAddress.update({
                where: { id: existing.id },
                data: { isActive: true, derivationIndex },
            });
        }
        return existing;
    }
    const poolUser = await prisma.user.findUnique({ where: { id: POOL_OWNER_ID }, select: { id: true } });
    if (!poolUser)
        throw new ValidationError('Pool owner account ' + POOL_OWNER_ID + ' does not exist; refusing to bind the pool hot address without its FK parent (create the system pool user first)');
    return prisma.depositAddress.create({
        data: {
            userId: POOL_OWNER_ID,
            network,
            asset,
            address: poolAddress,
            derivationIndex,
        },
    });
}
// The mixer/pool is a BUILTIN feature, always enabled (not env-gated).
function assertMixerEnabled() { }
function denomOf(network: any, asset: any, amount: any) {
    walletService.assertAssetOnNetwork(network, asset);
    const canon = canonicalAmount(amount);
    if (!poolDenominations(network, asset).some((d) => amountsEqual(d, canon)))
        throw new ValidationError('Amount ' + canon + ' is not a fixed pool denomination for ' + network + '/' + asset + ' (allowed: ' + poolDenominations(network, asset).join(', ') + ')');
    return canon;
}
/** TOTP step-up verify WITHOUT consuming (mirror of escrow.assertStepUpTx;
 *  duplicated here because escrow.service statically imports this module). */
async function assertStepUpTx(tx: any, userId: any, code: any, required: any, message: any) {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { totpEnabledAt: true, totpSecretEnc: true, totpLastStep: true } });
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
async function consumeStepUpTx(tx: any, userId: any, totp: any) {
    if (totp.step === null)
        return;
    const consumed = await tx.user.updateMany({ where: { id: userId, totpLastStep: totp.lastStep }, data: { totpLastStep: totp.step } });
    if (consumed.count === 0)
        throw new ConflictError('Authenticator code was used concurrently; request a new code');
}
async function ledgerTx(tx: any, a: any) {
    const entry = await tx.escrowLedgerEntry.create({ data: { userId: a.userId, entryType: a.type, account: a.account, counterAccount: a.counter, amount: new Prisma.Decimal(a.amount), asset: a.asset, network: a.network, txRef: a.txRef, idempotencyKey: a.idem, memo: a.memo } });
    // Same-transaction balance table update (O(1) reads; never drifts).
    await applyLedgerBalanceDeltaTx(tx, { account: a.account, asset: a.asset, network: a.network, signedDeltaBig: ledgerSignedDeltaBigInt(a.type, a.amount) });
    return entry;
}
/**
 * Notes belonging to a still-open mixed withdrawal are RESERVED for that
 * withdrawal's payouts: /pool/withdraw must never spend them (that races
 * the abort reversal for the same note). Returns the set of reserved ids.
 */
async function openMixedWithdrawalNoteIds(tx: any, userId: any) {
    const open = await tx.withdrawal.findMany({ where: { userId, mixed: true, status: { in: ['PENDING', 'BROADCAST'] } }, select: { mixingPoolNoteIds: true } });
    const ids = new Set();
    for (const w of open)
        for (const nid of w.mixingPoolNoteIds ?? [])
            ids.add(nid);
    return ids;
}
async function claimBucket(tx: any, account: any) {
    const bucket = await tx.poolBucket.upsert({ where: { account }, update: {}, create: { account } });
    const claimed = await tx.poolBucket.updateMany({ where: { id: bucket.id, version: bucket.version }, data: { version: { increment: 1 } } });
    if (claimed.count === 0)
        throw new ConflictError('Concurrent pool operation - please retry');
}
async function poolBalance(client: any, network: any, asset: any, denom: any) {
    const acc = poolAccountName(network, asset, denom);
    return ledgerBalanceBigInt(client, { asset, network, account: acc });
}
async function walletBalanceTx(tx: any, userId: any, network: any, asset: any) {
    return ledgerBalanceBigInt(tx, { userId, asset, network });
}
function publicNote(n: any) {
    return { id: n.id, network: n.network, asset: n.asset, denomination: n.denomination.toString(), commitmentHash: n.commitmentHash, status: n.status, createdAt: n.createdAt };
}
function publicPayout(p: any) {
    return { id: p.id, network: p.network, asset: p.asset, denomination: p.denomination.toString(), toAddress: p.toAddress, status: p.status, txHash: p.txHash, queuedAt: p.queuedAt, broadcastAt: p.broadcastAt, createdAt: p.createdAt, notBeforeAt: p.notBeforeAt ?? null };
}
/**
 * Amount actually moved/locked per balance-funded note: the fixed
 * denomination PLUS the explicit pool network fee charged at entry. The
 * original user debit row (WITHDRAWAL on user:<id>:available with txRef =
 * note id) is authoritative so a later fee-config change can never alter what
 * a sweep sends or what a failure refunds. Fixture notes without a debit row
 * fall back to denomination + current fee.
 */
export async function poolFundDebitBigInt(client: any, note: { id: string; userId: string; denomination: any; asset: string }): Promise<bigint> {
    const denom = parseDecimalToBigInt(note.denomination.toString());
    const row = await client.escrowLedgerEntry.findFirst({
        where: { userId: note.userId, account: 'user:' + note.userId + ':available', txRef: note.id, entryType: LedgerEntryType.WITHDRAWAL },
        orderBy: { createdAt: 'asc' }, select: { amount: true },
    }).catch(() => null);
    if (row) {
        try {
            const v = parseDecimalToBigInt(row.amount.toString());
            if (v >= denom) return v;
        }
        catch { /* fall through to fallback */ }
    }
    return denom + poolNetworkFeeFor(note.asset, process.env);
}
export function poolNoteCreateData(a: any, id?: string) {
    const commitmentHash = 'poolcommit:' + createHash('sha256').update(['pool-note', a.network, a.asset, a.denom, randomUUID(), randomBytes(16).toString('hex')].join(':')).digest('hex');
    const auditEnc = encryptField(JSON.stringify({ userId: a.userId, source: a.source, depositIntentId: a.depositIntentId ?? null, txHash: a.txHash ?? null, fundKey: a.fundKey ?? null }));
    const data: any = { userId: a.userId, network: a.network, asset: a.asset, denomination: new Prisma.Decimal(a.denom), commitmentHash, status: a.noteStatus ?? 'UNSPENT', depositIntentId: a.depositIntentId, auditEnc };
    // Callers that need the ids up front (batch mint) supply them; single
    // inserts keep the schema's cuid default.
    if (id) data.id = id;
    return data;
}
export async function mintPoolNoteTx(tx: any, a: any) {
    return tx.poolNote.create({ data: poolNoteCreateData(a) });
}
/**
 * Batch note mint for mixed withdrawals: one INSERT for all parts, ids
 * generated up front so matching ledger rows can reference them. Must run
 * inside the caller's transaction (same tx as the ledger + balance updates).
 */
export async function mintPoolNotesBatchTx(tx: any, items: any[]): Promise<Array<{ id: string; denom: string }>> {
    if (!items.length) return [];
    const data = items.map((a) => poolNoteCreateData(a, randomUUID()));
    await tx.poolNote.createMany({ data });
    return data.map((d: any, i: number) => ({ id: d.id, denom: items[i]!.denom }));
}
export async function creditPoolDepositTx(tx: any, a: any) {
    // Canonical hash only: callers pass VerifiedTx.txHash, and this re-normalisation
    // keeps the pool-deposit idempotency key identical for case variants regardless.
    a = { ...a, txHash: normalizeTxHash(a.network, a.txHash) };
    const intentRow = await tx.depositIntent.findUnique({ where: { id: a.intentId }, select: { status: true, denomination: true, expectedAmount: true, kind: true, network: true, asset: true } });
    if (!intentRow || (intentRow.status !== DepositStatus.PENDING && intentRow.status !== DepositStatus.CONFIRMING))
        throw new ValidationError('Deposit intent is not creditable (status ' + (intentRow?.status ?? 'missing') + '); expected PENDING or CONFIRMING');
    if (intentRow.kind !== 'POOL' || intentRow.network !== a.network || intentRow.asset !== a.asset)
        throw new ValidationError('Pool deposit intent mismatch (kind/network/asset)');
    // Defence in depth: the minted denomination is the intent's OWN stored
    // denomination, never a value derived from the received amount. Callers
    // pass the canonical denomination as receivedAmount; it must agree with
    // the stored column exactly. (Legacy intents predate the column: fall back
    // to the passed value only when it is a listed denomination.)
    const storedDenom = intentRow.denomination != null ? canonicalAmount(intentRow.denomination.toString()) : null;
    const passedDenom = canonicalAmount(a.receivedAmount);
    if (storedDenom && storedDenom !== passedDenom)
        throw new ValidationError('Pool deposit denomination mismatch: intent denomination ' + storedDenom + ' != mint denomination ' + passedDenom + '; refusing to mint the wrong note');
    if (!storedDenom && !poolDenominations(a.network, a.asset).some((d) => amountsEqual(d, passedDenom)))
        throw new ValidationError('Pool deposit mint denomination ' + passedDenom + ' is not a listed denomination and the intent has no stored denomination');
    const denom = storedDenom ?? passedDenom;
    // Defence in depth (callers pass through creditTopUp's full origin check):
    // a tx broadcast by the platform signer is an internal sweep/payout and can
    // never mint a pool note.
    await assertNotPlatformOriginatedTransfer(tx, { network: a.network, txHash: a.txHash });
    // ONE uniqueness key per on-chain transfer, shared with top-up/order
    // credits ('deposit:<network>:<txHash>'). Legacy 'pool-deposit:' rows from
    // before the unification are still honoured to prevent a second credit.
    const existing = await tx.escrowLedgerEntry.findFirst({
        where: { idempotencyKey: { in: ['deposit:' + a.network + ':' + a.txHash, 'pool-deposit:' + a.network + ':' + a.txHash] } },
        select: { id: true },
    });
    if (existing)
        return { duplicate: true };
    // Mint-side double-credit guard (defence in depth, independent of callers):
    // SOLANA/SOLANA_DEVNET share signatures, so refuse when this signature
    // already credited (either prefix) on the sibling network.
    if (await solanaCreditRecordedOnSiblingNetwork(tx, a.network, a.txHash))
        return { duplicate: true };
    const account = poolAccountName(a.network, a.asset, denom);
    await claimBucket(tx, account);
    await ledgerTx(tx, { userId: a.userId, type: LedgerEntryType.DEPOSIT_CREDIT, account, counter: 'deposit:' + a.txHash, amount: denom, asset: a.asset, network: a.network, txRef: a.txHash, idem: 'deposit:' + a.network + ':' + a.txHash, memo: 'pool deposit credit (fixed denomination)' });
    const note = await mintPoolNoteTx(tx, { userId: a.userId, network: a.network, asset: a.asset, denom, source: 'deposit', depositIntentId: a.intentId, txHash: a.txHash });
    await tx.depositIntent.update({ where: { id: a.intentId }, data: { status: DepositStatus.CREDITED, receivedAmount: new Prisma.Decimal(denom), txHash: a.txHash, confirmations: a.confirmations, requiredConfirmations: requiredConfirmations(a.network), explorerUrl: explorerTxUrl(a.network, a.txHash), creditedAt: new Date() } });
    return { credited: true, noteId: note.id, denomination: denom };
}
export class PoolService {
    async depositIntent(userId: string, network: Network, asset: AssetCode, denomination: string, privacyMode: any) {
        assertMixerEnabled();
        const denom = denomOf(network, asset, denomination);
        const priv = await getPrivacySettings(userId, network, asset);
        const usePrivacy = (privacyMode ?? priv.enabled) && !priv.exempt;
        await prisma.walletAccount.upsert({ where: { userId }, update: {}, create: { userId } });
        // For MONERO, subaddress index 0 is reserved exclusively for the pool.
        // Other chains use HD path index 0 under POOL_OWNER_ID (per-user seed).
        const poolIndex = network === Network.MONERO ? XMR_POOL_SUBADDRESS_INDEX : 0;
        const poolAddress = await walletService.providerRef.deriveAddress(POOL_OWNER_ID, network, asset, poolIndex);
        screenAddress(network, poolAddress);
        // Bind a real DepositAddress row for the shared pool hot wallet so the
        // deposit watcher (handleScanTransfer) can attribute on-chain pool
        // deposits: POOL_OWNER_ID is the address owner, the POOL intent's userId
        // is the depositor. Without this row, pool-bound coins were invisible to
        // the scanner (or credited to whoever owned the destination address).
        // CRITICAL: never reassign userId on an existing row — that was the XMR
        // subaddress-0 theft (first user's address flipped to __pool__).
        const poolAddrRow = await bindPoolDepositAddress(network, asset, poolAddress, poolIndex);
        // Attribution on the SHARED pool address cannot rely on FIFO by
        // denomination: intent creation is free, so an attacker opening the
        // earliest intent for a denomination would collect the next honest
        // depositor's payment as their own note. Instead each intent gets a
        // UNIQUE tagged exact amount (denomination + capped, asset-scaled
        // tag from a DB-sequence bucket); only a deposit of exactly that
        // amount can credit this intent (matchIncoming exact-amount match),
        // and the minted note is still the canonical denomination (the tag
        // stays in the hot wallet as dust). The tag window is 1/10 of the
        // asset's smallest denomination and the sequence WRAPS inside it:
        // creating intents can never push the ask toward the next tier
        // (old k * 10^12 scheme let k~1000 double a 0.001 BTC ask).
        const seqAccount = 'pool-intent-seq:' + network + ':' + asset;
        let seq = 0;
        for (let attempt = 0; attempt < 20 && seq === 0; attempt++) {
            const bucket = await prisma.poolBucket.upsert({ where: { account: seqAccount }, update: {}, create: { account: seqAccount } });
            const claimedSeq = await prisma.poolBucket.updateMany({ where: { id: bucket.id, version: bucket.version }, data: { version: { increment: 1 } } });
            if (claimedSeq.count === 1)
                seq = bucket.version + 1;
        }
        if (!seq)
            throw new ConflictError('Concurrent pool intent creation - please retry');
        // Tag slots: candidate = denom + ((seq+attempt-1) mod slots + 1) * step.
        // seq comes from the bucket above and grows with EVERY intent (free to
        // create), so it must be wrapped into the capped window -- never used
        // raw. slots = window/step (BTC 10,000; ETH/BNB 10^15; SOL/XMR 10^10;
        // TRX/XRP 10^6 -- see poolMath poolTagSlots). If every slot in this
        // denomination's window is held by an open intent, fail closed instead
        // of minting outside the window; slots free up as intents expire.
        // Free-to-open intents must not let one account hoard the tag window:
        // cap unexpired open POOL intents per user/network/asset. Expired rows
        // (whether or not the reconciler has flipped them to EXPIRED yet) do
        // not count.
        const openNow = new Date();
        const openMine = await prisma.depositIntent.count({ where: { userId, network, asset, kind: 'POOL', status: { in: [DepositStatus.PENDING, DepositStatus.CONFIRMING] }, OR: [{ expiresAt: null }, { expiresAt: { gt: openNow } }] } });
        if (openMine >= MAX_OPEN_POOL_INTENTS_PER_USER)
            throw new ConflictError('Too many open pool deposit intents for ' + network + '/' + asset + ' (limit ' + MAX_OPEN_POOL_INTENTS_PER_USER + '); pay or wait for one to expire before creating another');
        const denomsForAsset = poolDenominations(network, asset);
        const tagWindow = poolTagWindow(denomsForAsset);
        const tagStep = poolTagStep(asset);
        // Explicit pool network fee charged ON TOP of the denomination: the
        // depositor sends denomination + fee + tag; the note still mints the
        // full fixed denomination and the fee stays in the hot wallet to pay
        // the payout's chain gas (payouts always send the full denomination).
        // The fee is reserved INSIDE the capped tag window, so the tagged ask
        // stays strictly below denomination + window (never the next tier).
        const feeBig = poolNetworkFeeFor(asset, process.env);
        const tagSlots = poolUsableTagSlots(denomsForAsset, asset, feeBig);
        if (tagWindow == null || tagStep == null || tagSlots < 1n)
            throw new ConflictError('Pool deposit tags are not configured for ' + network + '/' + asset + ', or the pool network fee POOL_NETWORK_FEE_' + asset + ' (' + bigintToDecimalString(feeBig) + ') leaves no room inside the ' + bigintToDecimalString(tagWindow ?? 0n) + ' tag window; refusing to create an uncapped or over-window deposit intent');
        const denomBig = parseDecimalToBigInt(denom);
        let exactAmount = null;
        const maxAttempts = tagSlots < 1000n ? Number(tagSlots) : 1000;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const k = ((BigInt(seq) + BigInt(attempt) - 1n) % tagSlots) + 1n;
            const candidate = bigintToDecimalString(denomBig + feeBig + k * tagStep);
            // A tag slot is held only by an UNEXPIRED open intent: rows past
            // expiresAt free their slot even before the reconciler flips them
            // to EXPIRED (they never used to flip at all, permanently wedging
            // the window).
            const clash = await prisma.depositIntent.findFirst({ where: { network, asset, kind: 'POOL', status: { in: [DepositStatus.PENDING, DepositStatus.CONFIRMING] }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }], expectedAmount: new Prisma.Decimal(candidate) }, select: { id: true } });
            if (!clash) {
                exactAmount = candidate;
                break;
            }
        }
        if (exactAmount == null)
            throw new ConflictError('Pool deposit tag window full for ' + denom + ' ' + asset + ' (all open-intent tags in use); try again after an open intent expires');
        // BEST-DESIGN INVARIANT: EVERY mixer deposit goes to the ONE shared
        // pool address. That shared address IS the anonymity set -- all users'
        // coins commingle there, so no observer can tell whose coin paid which
        // payout. Privacy mode must NEVER fork deposits onto per-user
        // addresses: a unique address per user re-creates the exact
        // address -> pool link the mixer exists to break. Privacy mode only
        // randomizes WITHDRAWAL timing (notBeforeAt) and rotates sweep origins.
        const intent = await prisma.depositIntent.create({ data: { userId, depositAddressId: poolAddrRow.id, network, asset, kind: 'POOL', denomination: new Prisma.Decimal(denom), expectedAmount: new Prisma.Decimal(exactAmount), requiredConfirmations: requiredConfirmations(network), expiresAt: new Date(Date.now() + env.DEPOSIT_EXPIRY_MINUTES * 60000) } });
        return { poolAddress, depositAddress: poolAddress, intentId: intent.id, network, asset, denomination: denom, exactAmount, networkFee: bigintToDecimalString(feeBig), kind: 'POOL', privacyMode: usePrivacy, derivationIndex: poolIndex };
    }
    async fundFromBalance(userId: string, input: any) {
        assertMixerEnabled();
        const denom = denomOf(input.network, input.asset, input.denomination);
        const account = poolAccountName(input.network, input.asset, denom);
        // Phase 1 (DB claim): debit the user's spendable balance and mint the
        // note in SWEEPING state. The note is NOT spendable yet: the coins are
        // still on the user's custodial deposit address, while pool payouts sign
        // from the shared pool hot wallet. Minting an immediately-spendable note
        // here (the old behaviour) paid this user out of other depositors' coins
        // and stranded their own ETH on their personal address, unwithdrawable
        // because the ledger balance was already debited.
        const claimed = await prisma.$transaction(async (tx) => {
            const dupLedger = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-fund:' + input.idempotencyKey } });
            if (dupLedger) {
                const note = dupLedger.txRef ? await tx.poolNote.findUnique({ where: { id: dupLedger.txRef } }) : null;
                if (!note || note.userId !== userId)
                    throw new ValidationError('idempotencyKey already used by another account');
                return { duplicate: true, note };
            }
            await tx.walletAccount.upsert({ where: { userId }, update: {}, create: { userId } });
            await lockWalletAccountTx(tx, userId);
            // Explicit, disclosed network fee on top of the denomination: the
            // user is debited denom + fee and the sweep moves denom + fee to
            // the shared hot wallet, so the note mints the full denomination
            // and the fee funds the pool payout's chain gas (payouts send the
            // full denomination, never denom - reserve).
            const denomBig = parseDecimalToBigInt(denom);
            const feeBig = poolNetworkFeeFor(input.asset, process.env);
            const totalBig = denomBig + feeBig;
            const bal = await walletBalanceTx(tx, userId, input.network, input.asset);
            if (bal < totalBig)
                throw new ValidationError('Insufficient balance: have ' + bigintToDecimalString(bal) + ' need ' + bigintToDecimalString(totalBig) + ' (' + denom + ' ' + input.asset + ' denomination + ' + bigintToDecimalString(feeBig) + ' ' + input.asset + ' network fee)');
            await claimBucket(tx, account);
            const note = await mintPoolNoteTx(tx, { userId, network: input.network, asset: input.asset, denom, source: 'balance', fundKey: input.idempotencyKey, noteStatus: 'SWEEPING' });
            await ledgerTx(tx, { userId, type: LedgerEntryType.WITHDRAWAL, account: 'user:' + userId + ':available', counter: 'pool-note:' + note.id, amount: bigintToDecimalString(totalBig), asset: input.asset, network: input.network, txRef: note.id, idem: 'pool-fund:' + input.idempotencyKey, memo: 'balance to pool note (denomination + explicit network fee; claim before sweep, note SWEEPING until coins reach pool hot wallet)' });
            await ledgerTx(tx, { userId, type: LedgerEntryType.DEPOSIT_CREDIT, account, counter: 'user:' + userId + ':available', amount: denom, asset: input.asset, network: input.network, txRef: note.id, idem: 'pool-fund-credit:' + input.idempotencyKey, memo: 'pool credit from user balance (pending on-chain sweep user->pool; network fee retained by pool hot wallet for payout gas)' });
            return { duplicate: false, note };
        });
        if (claimed.duplicate) {
            // A SWEEP_FAILED note was already refunded (Phase-1 debit reversed);
            // resurrecting it here would hand back a spendable note against the
            // restored balance. Refuse same-key replay: a fresh key (new
            // debit+mint) is the only way to fund again.
            if (claimed.note.status === 'SWEEP_FAILED')
                throw new ValidationError('Pool fund idempotencyKey was already used by a sweep that definitively failed and was refunded (note SWEEP_FAILED); retry with a fresh idempotencyKey so a new debit+mint occurs');
            // Idempotent replay: resume/confirm the sweep for the existing note
            // instead of silently returning a possibly-still-sweeping note.
            const swept = await this.sweepNoteToPool(claimed.note.id).catch(() => null);
            const fresh = swept ?? (await prisma.poolNote.findUniqueOrThrow({ where: { id: claimed.note.id } }));
            return { duplicate: true, note: publicNote(fresh) };
        }
        // Phase 2 (outside any DB tx): sweep the exact denomination from the
        // user's custodial deposit address into the shared pool hot wallet.
        // The draw is only backed once this lands. On definitive failure the
        // Phase-1 debit is reversed exactly once and the note is parked in
        // SWEEP_FAILED (never spendable), so the user keeps their balance.
        const swept = await this.sweepNoteToPool(claimed.note.id);
        return { note: publicNote(swept) };
    }
    /**
     * Move a SWEEPING balance-funded note's coins user -> pool hot wallet and
     * flip it to UNSPENT (spendable). Idempotent: the signer correlationId is
     * stable per note, and a note already UNSPENT is returned as-is. On a
     * definitive broadcast failure (no txHash exists), the Phase-1 ledger
     * debit is reversed exactly once and the note becomes SWEEP_FAILED;
     * that note is then DEAD: same-key fundFromBalance replays and direct
     * sweep calls are refused (re-sweeping a refunded note would resurrect
     * a spendable note against the restored balance). Funding again
     * requires a fresh idempotencyKey (new debit+mint). If the tx may have
     * landed (discovery finds it), the note is activated instead.
     */
    async sweepNoteToPool(noteId: any) {
        const note0 = await prisma.poolNote.findUnique({ where: { id: noteId } });
        if (!note0)
            throw new NotFoundError('Pool note not found');
        if (note0.status === 'UNSPENT' || note0.status === 'SPENT')
            return note0;
        if (note0.status === 'SWEEP_FAILED')
            throw new ValidationError('Pool note sweep already failed definitively and its debit was refunded (SWEEP_FAILED); refusing to resurrect it -- fund again with a fresh idempotencyKey (new debit+mint)');
        if (env.CHAIN_PROVIDER !== 'real' || !env.SIGNER_ENABLED) {
            throw new ValidationError('Pool sweep requires CHAIN_PROVIDER=real and SIGNER_ENABLED=true');
        }
        const poolIndex = note0.network === Network.MONERO ? XMR_POOL_SUBADDRESS_INDEX : 0;
        const poolAddress = await walletService.providerRef.deriveAddress(POOL_OWNER_ID, note0.network, note0.asset, poolIndex);
        // Full-value sweep: the note was funded with denomination + explicit
        // network fee (debited from the user at entry), and the sweep moves
        // EXACTLY that amount to the pool hot wallet. The hot wallet therefore
        // receives at least the full denomination per note (plus the fee that
        // funds the payout's gas), so pooled principal is never reduced by a
        // hidden reserve. The sweep's own chain fee is paid by the sender
        // (user deposit address) on top of the amount, as for any native send.
        const sweepBig = await poolFundDebitBigInt(prisma, { id: note0.id, userId: note0.userId, denomination: note0.denomination, asset: note0.asset });
        if (sweepBig <= 0n)
            throw new ValidationError('Pool note ' + note0.id + ' has a non-positive sweep amount; refusing to broadcast');
        const amount = bigintToDecimalString(sweepBig);
        let txHash;
        try {
            const sent = await walletService.providerRef.send({
                fromUserId: note0.userId, network: note0.network, asset: note0.asset, amount, toAddress: poolAddress,
                correlationId: 'pool_sweep_' + noteId,
            });
            txHash = sent.txHash;
        }
        catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            // Definite refusal (incl. insufficient funds on sweeps 2-9 of a mixed
            // withdrawal): NEVER run discovery -- sweep 1's identical transfer must
            // not prove this sweep. Unknown errors prove only via THIS sweep's
            // signer-recorded exact hash (correlationId pool_sweep_<noteId>).
            const definiteSweep = walletService.isDefiniteNoBroadcast(e);
            const discovered = definiteSweep ? null : await walletService.discoverOutgoingTx({ userId: note0.userId, network: note0.network, asset: note0.asset, amount, toAddress: poolAddress, after: new Date(Date.now() - 10 * 60 * 1000), correlationId: 'pool_sweep_' + noteId }).catch(() => null);
            if (!discovered) {
                // Fail closed like withdrawals/releases: "not found" (or an
                // unsupported chain) does not prove the sweep didn't land.
                // Reversing the debit here while the coins are in the pool hot
                // wallet would double-spend them. Only a definite pre-broadcast
                // refusal may reverse; anything else stays SWEEPING (non-spendable,
                // debit claimed) for reconciliation discovery / operator resolution.
                if (walletService.isDefiniteNoBroadcast(e)) {
                    await this.failSweepWithReversal(noteId, reason);
                    throw new ValidationError('Pool sweep definitively did not send; ledger debit reversed and note parked SWEEP_FAILED (fund again with a FRESH idempotencyKey; this note can never be re-swept): ' + reason.slice(0, 300));
                }
                throw new ValidationError('Pool sweep outcome UNKNOWN (discovery inconclusive); note left SWEEPING with debit claimed -- reconciliation will discover on-chain before any retry: ' + reason.slice(0, 300));
            }
            txHash = discovered;
        }
        // Sweep landed: stamp the note audit trail and make it spendable.
        // Guarded on still-SWEEPING so a note concurrently parked SWEEP_FAILED
        // (refunded) can never be flipped spendable by a late-finishing sweep.
        const claimedUpd = await prisma.poolNote.updateMany({
            where: { id: noteId, status: 'SWEEPING' },
            data: { status: 'UNSPENT', auditEnc: encryptField(JSON.stringify({ userId: note0.userId, source: 'balance', fundKey: null, sweepTxHash: txHash, poolAddress })) },
        });
        if (claimedUpd.count === 0) {
            const cur = await prisma.poolNote.findUnique({ where: { id: noteId } });
            if (cur?.status === 'UNSPENT' || cur?.status === 'SPENT')
                return cur;
            throw new ValidationError('Pool note is no longer SWEEPING (status ' + (cur?.status ?? 'missing') + '); refusing to activate it -- its debit was already reversed, fund again with a fresh idempotencyKey');
        }
        return await prisma.poolNote.findUniqueOrThrow({ where: { id: noteId } });
    }
    /** Reverse a failed sweep's Phase-1 debit exactly once; park note SWEEP_FAILED. */
    async failSweepWithReversal(noteId: any, reason: any) {
        await prisma.$transaction(async (tx) => {
            const note = await tx.poolNote.findUnique({ where: { id: noteId } });
            if (!note || note.status === 'UNSPENT' || note.status === 'SPENT')
                return;
            // Claim with a status-conditional update BEFORE booking any refund:
            // if a concurrent spend already took the note, count=0 and we book
            // nothing (booking first, then overwriting, double-spent the note).
            const claimed = await tx.poolNote.updateMany({ where: { id: noteId, status: note.status }, data: { status: 'SWEEP_FAILED' } });
            if (claimed.count === 0)
                return;
            const already = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-fund-reversal:' + noteId } });
            if (!already) {
                // Restore the FULL original debit (denomination + explicit
                // network fee): the user paid both at entry and the sweep never
                // landed, so both must come back. The pool account is reversed
                // by the minted denomination only (the fee was never credited
                // to the denomination account).
                const refundBig = await poolFundDebitBigInt(tx, { id: note.id, userId: note.userId, denomination: note.denomination, asset: note.asset });
                await ledgerTx(tx, { userId: note.userId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + note.userId + ':available', counter: 'pool-note:' + noteId, amount: bigintToDecimalString(refundBig), asset: note.asset, network: note.network, txRef: noteId, idem: 'pool-fund-reversal:' + noteId, memo: 'pool sweep failure reversal of balance debit (denomination + network fee): ' + reason.slice(0, 180) });
                await ledgerTx(tx, { type: LedgerEntryType.REVERSAL, account: poolAccountName(note.network, note.asset, note.denomination.toString()), counter: 'pool-note:' + noteId, amount: note.denomination.toString(), asset: note.asset, network: note.network, txRef: noteId, idem: 'pool-fund-credit-reversal:' + noteId, memo: 'pool sweep failure reversal of pool credit' });
            }
        });
    }
    async myNotes(userId: string, page: number = 1, limit: number = 20) {
        assertMixerEnabled();
        const { skip, take } = getPagination(page, limit);
        const where = { userId, status: 'UNSPENT' as const };
        // Selective select: publicNote consumes only these columns — auditEnc
        // (staff linkage ciphertext) is never fetched into this user path.
        const [notes, total, comboRows] = await Promise.all([
            prisma.poolNote.findMany({ where, skip, take, orderBy: { createdAt: 'asc' }, select: { id: true, network: true, asset: true, denomination: true, commitmentHash: true, status: true, createdAt: true } }),
            prisma.poolNote.count({ where }),
            // Stats combos come from ALL the user's unspent notes (one bounded
            // groupBy), not just the current page, so pagination cannot make
            // a bucket vanish from poolStats.
            prisma.poolNote.groupBy({ by: ['network', 'asset', 'denomination'], where }),
        ]);
        const stats = [];
        for (const c of comboRows) {
            const bal = await poolBalance(prisma, c.network, c.asset, c.denomination.toString());
            const count = await prisma.poolNote.count({ where: { network: c.network, asset: c.asset, denomination: c.denomination, status: 'UNSPENT' } });
            stats.push({ network: c.network, asset: c.asset, denomination: c.denomination.toString(), unspentNotes: count, poolBalance: bigintToDecimalString(bal) });
        }
        return { notes: notes.map(publicNote), poolStats: stats, meta: buildPaginatedResponse(notes, total, page, limit).meta };
    }
    async withdraw(userId: string, input: any) {
        assertMixerEnabled();
        const denom = denomOf(input.network, input.asset, input.denomination);
        if (!isValidAddressForNetwork(input.network, input.toAddress))
            throw new ValidationError('Invalid destination address for ' + input.network);
        if (input.network === Network.ETHEREUM || input.network === Network.BSC || input.network === Network.SEPOLIA)
            input = { ...input, toAddress: normalizeEvmAddress(input.toAddress) };
        // Same guards as escrow.requestWithdrawal: ban (defense-in-depth behind
        // the authenticate middleware), then inside the tx TOTP step-up and the
        // USD-denominated velocity caps with tally booking.
        const userRow = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { isBanned: true, bannedUntil: true } });
        if (userRow.isBanned || (userRow.bannedUntil && userRow.bannedUntil > new Date()))
            throw new ForbiddenError('Account is banned');
        // Privacy mode (exit side only): destination must be a DIFFERENT address
        // than the shared pool address and the user's own deposit address.
        {
            const privDest = await getPrivacySettings(userId, input.network, input.asset);
            const usePrivDest = ((input.privacyMode ?? privDest.enabled) && !privDest.exempt);
            if (usePrivDest) {
                const poolIdx = input.network === Network.MONERO ? XMR_POOL_SUBADDRESS_INDEX : 0;
                const poolAddrDest = await walletService.providerRef.deriveAddress(POOL_OWNER_ID, input.network, input.asset, poolIdx).catch(() => null);
                const ownDep = await prisma.depositAddress.findFirst({ where: { userId, network: input.network, asset: input.asset, isActive: true }, select: { address: true } });
                assertPrivacyDestination(input.network, input.asset, input.toAddress, poolAddrDest, ownDep?.address ?? null);
            }
        }
        await prisma.walletAccount.upsert({ where: { userId }, update: {}, create: { userId } });
        screenAddress(input.network, input.toAddress);
        const account = poolAccountName(input.network, input.asset, denom);
        const requestKey = 'pool-withdraw:' + input.idempotencyKey;
        const result = await prisma.$transaction(async (tx) => {
            const existing = await tx.poolPayout.findMany({ where: { requestKey } });
            if (existing.length) {
                if (existing[0]!.userId !== userId)
                    throw new ValidationError('idempotencyKey already used by another account');
                return { duplicate: true, payouts: existing.map(publicPayout) };
            }
            // Idempotent replays returned above never burn a TOTP code (same
            // ordering as escrow.requestWithdrawal).
            const totp = await assertStepUpTx(tx, userId, input.totpCode, env.TOTP_STEP_UP_REQUIRED, 'Two-factor authentication (TOTP) is required before withdrawing funds');
            const acct = await tx.walletAccount.findUniqueOrThrow({ where: { userId } });
            if (acct.status !== 'ACTIVE')
                throw new ForbiddenError('Wallet account is not active');
            await claimBucket(tx, account);
            let ids: string[] = input.noteIds && input.noteIds.length ? Array.from(new Set<string>(input.noteIds)) : [];
            // Lock notes belonging to open mixed withdrawals out of direct spend:
            // they are reserved for their parent withdrawal's payouts, and an
            // abort of that parent reverses exactly those notes.
            const reserved = await openMixedWithdrawalNoteIds(tx, userId);
            if (!ids.length) {
                const mine = await tx.poolNote.findMany({ where: { userId, network: input.network, asset: input.asset, denomination: new Prisma.Decimal(denom), status: 'UNSPENT' }, orderBy: { createdAt: 'asc' }, take: 100, select: { id: true } });
                ids = mine.map((n) => n.id).filter((id) => !reserved.has(id));
            }
            else {
                const clash = ids.filter((id) => reserved.has(id));
                if (clash.length)
                    throw new ValidationError('One or more notes belong to an open mixed withdrawal and are reserved for its payouts; wait for it to settle or cancel it first');
            }
            if (!ids.length)
                throw new ValidationError('No unspent notes of denomination ' + denom + ' to spend');
            const totalAmtBig = parseDecimalToBigInt(denom) * BigInt(ids.length);
            const amtStr = bigintToDecimalString(totalAmtBig);
            const now = new Date();
            const windowStart = acct.dailyWindowStart && now.getTime() - acct.dailyWindowStart.getTime() < 24 * 3600 * 1000 ? acct.dailyWindowStart : now;
            const dailySoFar = windowStart === acct.dailyWindowStart ? parseDecimalToBigInt(acct.dailyWithdrawn.toString()) : 0n;
            const usdWindowStart = acct.dailyUsdWindowStart && now.getTime() - acct.dailyUsdWindowStart.getTime() < 24 * 3600 * 1000 ? acct.dailyUsdWindowStart : now;
            const usdSoFar = usdWindowStart === acct.dailyUsdWindowStart ? parseDecimalToBigInt(acct.dailyWithdrawnUsd.toString()) : 0n;
            const capCheck = checkWithdrawalCaps({ asset: input.asset, amount: amtStr, dailyUsdSoFarScaled: usdSoFar });
            if (!capCheck.ok)
                throw new ValidationError(capCheck.reason || 'Withdrawal exceeds USD caps');
            const usdAmt = capCheck.usdValueScaled ?? 0n;
            const claimedAcct = await tx.walletAccount.updateMany({
                where: { id: acct.id, version: acct.version, status: 'ACTIVE' },
                data: { version: { increment: 1 }, dailyWithdrawn: new Prisma.Decimal(bigintToDecimalString(dailySoFar + totalAmtBig)), dailyWindowStart: windowStart, dailyWithdrawnUsd: new Prisma.Decimal(bigintToDecimalString(usdSoFar + usdAmt)), dailyUsdWindowStart: usdWindowStart },
            });
            if (claimedAcct.count === 0)
                throw new ConflictError('Concurrent withdrawal - please retry');
            let poolBal = await poolBalance(tx, input.network, input.asset, denom);
            for (let i = 0; i < ids.length; i++) {
                const next = debitExact(poolBal, denom);
                if (next === null)
                    throw new ValidationError('Insufficient pool balance for denomination ' + denom);
                poolBal = next;
            }
            await consumeStepUpTx(tx, userId, totp);
            const claimed = await tx.poolNote.updateMany({ where: { id: { in: ids }, userId, network: input.network, asset: input.asset, denomination: new Prisma.Decimal(denom), status: 'UNSPENT' }, data: { status: 'SPENT', spentAt: new Date() } });
            if (claimed.count !== ids.length)
                throw new ValidationError('One or more notes are not spendable (already spent, wrong denomination, or not yours)');
            const privBase = await getPrivacySettingsWith(tx, userId, input.network, input.asset);
            const priv = { ...privBase, enabled: (input.privacyMode ?? privBase.enabled) && !privBase.exempt };
            const payouts = [];
            for (let i = 0; i < ids.length; i++) {
                const p = await tx.poolPayout.create({ data: { userId, network: input.network, asset: input.asset, denomination: new Prisma.Decimal(denom), toAddress: input.toAddress, requestKey, idempotencyKey: requestKey + ':' + i, notBeforeAt: privacyNotBefore(priv) } });
                await tx.poolNote.update({ where: { id: ids[i]! }, data: { payoutId: p.id } });
                await ledgerTx(tx, { userId, type: LedgerEntryType.WITHDRAWAL, account, counter: 'pool-payout:' + p.id, amount: denom, asset: input.asset, network: input.network, txRef: p.id, idem: 'pool-spend:' + p.id, memo: 'pool payout debit (note claimed before broadcast)' });
                payouts.push(p);
            }
            return { payouts: payouts.map(publicPayout) };
        });
        setImmediate(() => { this.maybeTriggerEpoch(input.network, input.asset).catch(() => undefined); });
        return result;
    }
    async myPayout(id: any, userId: string) {
        assertMixerEnabled();
        const p = await prisma.poolPayout.findUnique({ where: { id } });
        if (!p || p.userId !== userId)
            throw new NotFoundError('Pool withdrawal not found');
        return publicPayout(p);
    }
    async epochReady(network: Network, asset: AssetCode) {
        const now = new Date();
        // Eligible = QUEUED and (privacy hold elapsed). Held payouts are simply
        // not epoch-eligible yet; they never block OTHER users' ready epochs.
        const eligible = await prisma.poolPayout.findMany({ where: { network, asset, status: 'QUEUED', OR: [{ notBeforeAt: null }, { notBeforeAt: { lte: now } }] }, select: { userId: true, queuedAt: true }, orderBy: { queuedAt: 'asc' }, take: 1000 });
        const queued = eligible.length;
        const minDistinct = Math.max(1, env.MIXER_MIN_DISTINCT_USERS || 2);
        if (queued < env.MIXER_MIN_EPOCH_NOTES)
            return { ready: false, queued, reason: 'Only ' + queued + ' eligible queued payout(s); need MIXER_MIN_EPOCH_NOTES=' + env.MIXER_MIN_EPOCH_NOTES };
        // Anonymity set is counted in DISTINCT USERS, not payout rows: two
        // denomination parts from one user sat in the batch of 2 and settled
        // with zero cover traffic from anyone else.
        const users = distinctUsers(eligible.map((p) => p.userId));
        if (users < minDistinct)
            return { ready: false, queued, distinctUsers: users, reason: 'Only ' + users + ' distinct user(s) in epoch; need MIXER_MIN_DISTINCT_USERS=' + minDistinct + ' (multiple payouts from one user count once)' };
        const oldest = eligible[0];
        if (oldest && oldest.queuedAt.getTime() + env.MIXER_MIN_DELAY_SEC * 1000 > now.getTime())
            return { ready: false, queued, distinctUsers: users, reason: 'MIXER_MIN_DELAY_SEC=' + env.MIXER_MIN_DELAY_SEC + ' has not elapsed since oldest queued payout' };
        return { ready: true, queued, distinctUsers: users };
    }
    /** Timer entry: settle every ready (network,asset) epoch. Called on an
     *  interval by the worker loop and by jobService.reconcile so QUEUED
     *  payouts never wait for other activity or a staff action. */
    async sweepReadyEpochs() {
        const groups = await prisma.poolPayout.groupBy({ by: ['network', 'asset'], where: { status: 'QUEUED' } });
        let settled = 0;
        for (const g of groups) {
            try {
                if (await this.maybeTriggerEpoch(g.network, g.asset))
                    settled++;
            }
            catch { /* next sweep retries */ }
        }
        return settled;
    }
    async maybeTriggerEpoch(network: Network, asset: AssetCode) {
        const r = await this.epochReady(network, asset);
        if (!r.ready)
            return null;
        return this.settleEpoch({ id: 'system', role: Role.ADMIN }, network, asset, false);
    }
    async settleEpoch(actor: Actor, network: Network, asset: AssetCode, force: any = false, totpCode?: any) {
        assertMixerEnabled();
        walletService.assertAssetOnNetwork(network, asset);
        if (actor.id !== 'system' && !isStaff(actor))
            throw new ForbiddenError('Staff only');
        // FORCING an epoch is the most powerful moderator action (it waives the
        // delay/count minimums and decides WHEN everyone's payouts broadcast).
        // Admin-only, and a mandatory fresh TOTP step-up consumed inside the
        // claim transaction below. Moderators may settle READY epochs only.
        if (force && actor.id !== 'system') {
            if (actor.role !== Role.ADMIN)
                throw new ForbiddenError('Only admins may force a mixer epoch (moderators may settle ready epochs)');
        }
        const ready = await this.epochReady(network, asset);
        if (!force && !ready.ready)
            throw new ValidationError('Epoch not ready: ' + ready.reason);
        if (force && !ready.ready) {
            // Force may waive the delay/count minimums but NEVER the anonymity
            // set: settling one user's parts alone links them trivially.
            const minDistinct = Math.max(1, env.MIXER_MIN_DISTINCT_USERS || 2);
            if ((ready.distinctUsers ?? 0) < minDistinct)
                throw new ValidationError('Refusing forced epoch: ' + ready.reason);
        }
        const seed = randomBytes(32);
        const claimed = await prisma.$transaction(async (tx) => {
            if (actor.id !== 'system') {
                // Mandatory staff TOTP for ANY manual epoch settle (force or ready):
                // fails closed if the staff actor has not enrolled TOTP. The system
                // timer sweep (actor 'system') is the only exempt caller.
                const u = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { totpEnabledAt: true, totpSecretEnc: true, totpLastStep: true } });
                if (!u.totpEnabledAt || !u.totpSecretEnc)
                    throw new ValidationError('Staff TOTP must be enabled before settling a mixer epoch');
                if (!totpCode)
                    throw new ValidationError('A fresh authenticator code is required to settle a mixer epoch');
                const check = verifyTotpCode(decryptTotpSecret(u.totpSecretEnc), totpCode, u.totpLastStep);
                if (!check.matched || check.step === null)
                    throw new ValidationError('Invalid or previously used authenticator code');
                const consumed = await tx.user.updateMany({ where: { id: actor.id, totpLastStep: u.totpLastStep }, data: { totpLastStep: check.step } });
                if (consumed.count === 0)
                    throw new ConflictError('Authenticator code was used concurrently; request a new code');
            }
            const now = new Date();
            const queued = await tx.poolPayout.findMany({ where: { network, asset, status: 'QUEUED', OR: [{ notBeforeAt: null }, { notBeforeAt: { lte: now } }] }, orderBy: { queuedAt: 'asc' }, take: 1000 });
            if (!queued.length)
                throw new ValidationError('No queued pool payouts for ' + network + '/' + asset);
            const batch = await tx.mixerBatch.create({ data: { network, asset, shuffleSeed: seed.toString('hex') } });
            const order = shuffleIds(queued.map((p) => p.id), seed);
            let total = 0n;
            const byId = new Map(queued.map((p) => [p.id, p]));
            for (const pid of order) {
                const upd = await tx.poolPayout.updateMany({ where: { id: pid, status: 'QUEUED' }, data: { status: 'BROADCAST', batchId: batch.id, broadcastAt: new Date() } });
                if (upd.count === 0)
                    throw new ConflictError('Payout ' + pid + ' claimed concurrently');
                total += parseDecimalToBigInt(byId.get(pid)!.denomination.toString());
            }
            await tx.mixerBatch.update({ where: { id: batch.id }, data: { status: 'CLOSED', totalAmount: new Prisma.Decimal(bigintToDecimalString(total)), itemCount: order.length } });
            return { batchId: batch.id, order, total: bigintToDecimalString(total) };
        });
        const { jobService: jm } = await import('./job.service.js');
        for (const pid of claimed.order)
            await jm.enqueue('BROADCAST_POOL_PAYOUT', { payoutId: pid, network }, 'pool-payout:' + pid);
        // Selective select + staff serialization. The claim above is bounded
        // (take:1000), so take:1000 here returns every payout just settled —
        // and moderators no longer receive shuffleSeed/full toAddresses via
        // a raw spread (previously leaked on both settle and list).
        const batch = await prisma.mixerBatch.findUniqueOrThrow({ where: { id: claimed.batchId }, select: { id: true, network: true, asset: true, status: true, totalAmount: true, itemCount: true, shuffleSeed: true, memo: true, createdAt: true, updatedAt: true, payouts: { take: 1000, orderBy: { queuedAt: 'asc' }, select: STAFF_POOL_PAYOUT_SELECT } } });
        return serializeMixerBatchForStaff(batch as never, actor as never);
    }
    /** Staff epoch list: explicit page/limit over epochs, nested payouts capped
     * at STAFF_LIST_NESTED_CAP with a truncation flag (full members via
     * listEpochPayouts). shuffleSeed is admin-only (serializer). */
    async listEpochs(actor: any, page: number = 1, limit: number = 20) {
        assertMixerEnabled();
        if (!isStaff(actor)) throw new ForbiddenError('Staff only');
        const { skip, take } = getPagination(page, limit);
        const [rows, total] = await Promise.all([
            prisma.mixerBatch.findMany({ skip, take, orderBy: { createdAt: 'desc' }, select: { id: true, network: true, asset: true, status: true, totalAmount: true, itemCount: true, shuffleSeed: true, memo: true, createdAt: true, updatedAt: true, payouts: { take: STAFF_LIST_NESTED_CAP, orderBy: { queuedAt: 'asc' }, select: STAFF_POOL_PAYOUT_SELECT } } }),
            prisma.mixerBatch.count(),
        ]);
        const data = rows.map((b) => serializeMixerBatchForStaff(b as never, actor));
        return buildPaginatedResponse(stripForbiddenStaffFields(data, actor), total, page, limit);
    }
    /** One epoch's payouts, paginated (the list view only previews them). */
    async listEpochPayouts(actor: any, epochId: string, page: number, limit: number) {
        assertMixerEnabled();
        if (!isStaff(actor)) throw new ForbiddenError('Staff only');
        const batch = await prisma.mixerBatch.findUnique({ where: { id: epochId }, select: { id: true } });
        if (!batch) throw new NotFoundError('Mixer epoch not found');
        const { skip, take } = getPagination(page, limit);
        const where = { batchId: epochId };
        const [rows, total] = await Promise.all([
            prisma.poolPayout.findMany({ where, skip, take, orderBy: { queuedAt: 'asc' }, select: STAFF_POOL_PAYOUT_SELECT }),
            prisma.poolPayout.count({ where }),
        ]);
        const data = rows.map((p) => serializePoolPayoutForStaff(p as never, actor));
        return buildPaginatedResponse(stripForbiddenStaffFields(data, actor), total, page, limit);
    }
    /**
     * Exact amount a pool payout broadcasts: the FULL fixed denomination.
     * Payouts never subtract a gas reserve (that silently turned a 0.001 BTC
     * or 10 TRX withdrawal into half its value). Chain gas is paid by the
     * shared hot wallet out of the explicit per-note network fee collected at
     * entry (denomination + fee stays in the hot wallet per note), so the
     * recipient receives exactly the denomination and pooled principal is
     * never spent on gas.
     */
    private payoutSendAmount(p: { asset: any; denomination: any }): string {
        const denom = parseDecimalToBigInt(p.denomination.toString());
        if (denom <= 0n)
            throw new ValidationError('Pool payout denomination must be positive; refusing to broadcast');
        return bigintToDecimalString(denom);
    }
    /**
     * Proof-of-broadcast state for one pool payout. Only 'not-sent' may ever
     * be failed/refunded:
     *  - 'confirmed': a real on-chain transfer proven by its EXACT hash
     *    (recorded txHash, or the signer's pre-broadcast signed hash);
     *  - 'not-sent': positively proven nothing left our signer -- it refused
     *    before broadcast (row FAILED) or never even claimed this payout's
     *    correlationId (NOT_FOUND), or the send could not be constructed
     *    (invalid non-positive payout amount);
     *  - 'unknown': everything else (timeout after send, signer unreachable,
     *    UNKNOWN row, hash not yet visible). A tx may still confirm, so the
     *    payout must stay BROADCAST with its note/debit claimed.
     */
    private async payoutBroadcastState(p: any): Promise<{ state: 'confirmed'; txHash: string } | { state: 'not-sent' } | { state: 'unknown' }> {
        // 1. A recorded hash can only ever be resolved as confirmed or unknown,
        //    never as "not sent": the tx may simply not be visible right now.
        if (p.txHash) {
            const v = await chainService.verifyTx(p.network, p.txHash, p.asset).catch(() => null);
            return v ? { state: 'confirmed', txHash: v.txHash } : { state: 'unknown' };
        }
        let amount: string;
        try {
            amount = this.payoutSendAmount(p);
        }
        catch {
            // broadcastPayout throws before calling the signer for this payout.
            return { state: 'not-sent' };
        }
        // 2. Exact-hash discovery: the signer persists the signed hash BEFORE
        //    broadcasting, so a landed payout is proven by that exact tx.
        const corr = 'pool_' + p.id;
        const discovered = await walletService.discoverOutgoingTx({
            userId: POOL_OWNER_ID, network: p.network, asset: p.asset, amount, toAddress: p.toAddress,
            after: p.broadcastAt ?? p.createdAt, correlationId: corr,
        }).catch(() => null);
        if (discovered)
            return { state: 'confirmed', txHash: discovered };
        // 3. The signer's own record is the only proof of a definite non-send.
        //    null = signer unreachable -> inconclusive, NOT a refusal.
        const row = await lookupBroadcastRemote(corr);
        if (row && (row.status === 'FAILED' || row.status === 'NOT_FOUND'))
            return { state: 'not-sent' };
        return { state: 'unknown' };
    }
    /** Mark a payout CONFIRMED with its proven txHash, then settle parent/batch. */
    private async markPayoutConfirmed(p: any, txHash: string) {
        const upd = await prisma.poolPayout.updateMany({
            where: { id: p.id, status: { in: ['QUEUED', 'BROADCAST'] } },
            data: { status: 'CONFIRMED', txHash, broadcastAt: p.broadcastAt ?? new Date() },
        });
        if (upd.count === 0)
            return;
        await prisma.$transaction(async (tx) => { if (p.withdrawalId)
            await settleMixedWithdrawalTx(tx, p.withdrawalId); }).catch(() => undefined);
        await this.maybeSettleBatch(p.batchId).catch(() => undefined);
    }
    /**
     * Reconcile pool payouts left in BROADCAST: confirm them when the exact tx
     * is proven on-chain, fail + refund ONLY with positive proof that nothing
     * was sent (otherwise stay claimed for discovery/operator resolution).
     */
    async reconcileBroadcastPayouts(graceMinutes: number = 15, limit: number = 50) {
        const cutoff = new Date(Date.now() - graceMinutes * 60 * 1000);
        const payouts = await prisma.poolPayout.findMany({
            where: { status: 'BROADCAST', updatedAt: { lt: cutoff } },
            orderBy: { updatedAt: 'asc' }, take: limit,
        });
        const out = { confirmed: 0, failed: 0, unknown: 0 };
        for (const p of payouts) {
            try {
                const proof = await this.payoutBroadcastState(p);
                if (proof.state === 'confirmed') {
                    await this.markPayoutConfirmed(p, proof.txHash);
                    out.confirmed++;
                }
                else if (proof.state === 'not-sent') {
                    const r = await this.failPayout(p.id, 'reconcile: no broadcast was ever sent for this payout (signer never sent or definitely refused); refunded');
                    if (r.failed)
                        out.failed++;
                    else
                        out.unknown++;
                }
                else {
                    out.unknown++;
                    await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'POOL_PAYOUT_STUCK_UNKNOWN', entityType: 'PoolPayout', entityId: p.id, userId: p.userId, amount: p.denomination.toString(), asset: p.asset, network: p.network, details: { note: 'broadcast outcome unknown; debit and note stay claimed (never auto-refunded on uncertainty)' } }).catch(() => undefined);
                }
            }
            catch {
                out.unknown++;
            }
        }
        return out;
    }
    async broadcastPayout(payoutId: any) {
        const p = await prisma.poolPayout.findUnique({ where: { id: payoutId } });
        if (!p)
            throw new NotFoundError('Pool payout not found');
        // Terminal/status gate: FAILED payouts were already settled/reversed by
        // failPayout (parent mixed-withdrawal reversal and/or tally restore) —
        // re-broadcasting would pay AGAIN after the refund. CONFIRMED is an
        // idempotent no-op regardless of txHash presence. QUEUED payouts must go
        // through settleEpoch (which claims them to BROADCAST) so the epoch
        // shuffle/settle rules cannot be bypassed by a direct call.
        if (p.status === 'FAILED')
            throw new ValidationError('Pool payout is FAILED (terminal; its failure was already settled/reversed) — refusing to broadcast; a failed payout can never be re-sent');
        if (p.status === 'CONFIRMED')
            return { duplicate: true };
        if (p.status === 'QUEUED')
            throw new ValidationError('Pool payout is QUEUED, not yet claimed by a settled epoch (BROADCAST); refusing direct broadcast outside the epoch');
        // Defence in depth: never broadcast a payout funded by a note whose
        // coins have not actually reached the pool hot wallet.
        const fundedNote = await prisma.poolNote.findFirst({ where: { payoutId } });
        if (fundedNote && fundedNote.status !== 'UNSPENT' && fundedNote.status !== 'SPENT') {
            throw new ValidationError('Pool payout note is not settled on-chain (status ' + fundedNote.status + '); refusing to broadcast');
        }
        screenAddress(p.network, p.toAddress);
        if (p.txHash) {
            const v = await chainService.verifyTx(p.network, p.txHash, p.asset).catch(() => null);
            if (!v)
                throw new Error('Existing pool payout txHash could not be re-verified; refusing to resend');
            await this.markPayoutConfirmed(p, v.txHash ?? p.txHash);
            return { duplicate: true };
        }
        if (env.CHAIN_PROVIDER !== 'real' || !env.SIGNER_ENABLED) {
            throw new Error('Pool broadcast requires CHAIN_PROVIDER=real and SIGNER_ENABLED=true');
        }
        // Retry after an ambiguous failure: prove THIS payout by its signer-recorded
        // exact hash before any re-send (never by a look-alike identical payout).
        // Discovery expects the EXACT amount actually sent — the full fixed
        // denomination (payoutSendAmount); verifyExactTxHash compares
        // receivedAmount === expected amount exactly, so any other amount would
        // miss a landed payout and a retry would re-send from the pool.
        const payoutAmount = this.payoutSendAmount(p);
        if (env.SIGNER_ENABLED) {
            const discovered = await walletService.discoverOutgoingTx({ userId: POOL_OWNER_ID, network: p.network, asset: p.asset, amount: payoutAmount, toAddress: p.toAddress, after: p.broadcastAt ?? p.createdAt, correlationId: "pool_" + payoutId }).catch(() => null);
            if (discovered) {
                await this.markPayoutConfirmed(p, discovered);
                return { txHash: discovered, duplicate: true };
            }
        }
        // Full-denomination payout: the hot wallet sends exactly the
        // denomination and pays the chain fee on top from the explicit
        // per-note network fee collected at entry (direct deposits: denomination
        // + fee + tag; balance-funded: denomination + fee swept to the pool).
        // Per note the hot wallet therefore receives >= denomination + fee and
        // sends denomination + gas, staying solvent while the user receives the
        // full fixed denomination.
        let txHash: string;
        try {
            txHash = await sendFromUserWallet({ fromUserId: POOL_OWNER_ID, network: p.network, asset: p.asset, amount: payoutAmount, toAddress: p.toAddress, correlationId: "pool_" + payoutId });
        }
        catch (err) {
            // A throw does NOT prove "not sent": the signer/RPC call can time
            // out AFTER the tx landed. Mirror broadcastWithdrawal/sweepNoteToPool:
            //  - discovered by exact hash -> CONFIRMED, never refund;
            //  - signer positively refused before broadcast (definite) -> the
            //    only case that may fail + refund;
            //  - anything else is UNKNOWN: leave the payout BROADCAST with its
            //    note and debit claimed. Refunding here paid the user back for
            //    coins that could still confirm (and left the note SPENT with
            //    no compensation for a standalone withdraw).
            const reason = (err instanceof Error ? err.message : 'pool payout broadcast failed').slice(0, 500);
            const definite = walletService.isDefiniteNoBroadcast(err);
            const discovered = definite ? null : await walletService.discoverOutgoingTx({
                userId: POOL_OWNER_ID, network: p.network, asset: p.asset, amount: payoutAmount, toAddress: p.toAddress,
                after: p.broadcastAt ?? p.createdAt, correlationId: "pool_" + payoutId,
            }).catch(() => null);
            if (discovered) {
                await this.markPayoutConfirmed(p, discovered);
                await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'POOL_PAYOUT_DISCOVERED_AFTER_ERROR', entityType: 'PoolPayout', entityId: String(payoutId), userId: p.userId, amount: p.denomination.toString(), asset: p.asset, network: p.network, details: { txHash: discovered, sendError: reason.slice(0, 300) } }).catch(() => undefined);
                return { txHash: discovered, duplicate: true };
            }
            if (definite) {
                // Positive pre-broadcast refusal (bad address, signer ceiling,
                // insufficient funds at sign time, ...): safe to fail + refund.
                await this.failPayout(payoutId, 'pool payout broadcast definitively refused (nothing sent): ' + reason);
                return { failed: true, reason };
            }
            await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'POOL_PAYOUT_BROADCAST_UNKNOWN', entityType: 'PoolPayout', entityId: String(payoutId), userId: p.userId, amount: p.denomination.toString(), asset: p.asset, network: p.network, details: { reason: reason.slice(0, 300), note: 'debit and note stay claimed; discovery/reconciler will confirm or prove not sent before any refund' } }).catch(() => undefined);
            throw err; // job retries; a retry only re-discovers (signer never re-sends UNKNOWN)
        }
        await this.markPayoutConfirmed(p, txHash);
        return { txHash };
    }
    /**
     * Fail one payout (reconciler / exhausted broadcast job): mark FAILED and
     * settle the money side exactly once.
     *
     * PROOF-GATED: a payout is failed ONLY when we can positively prove its
     * broadcast never left (signer refused before broadcast, or never even
     * claimed the correlationId). If the tx is proven on-chain it is confirmed
     * instead; if the outcome is UNKNOWN (or a txHash exists) the payout stays
     * BROADCAST with its note/debit claimed -- refunding an UNKNOWN broadcast
     * would hand the user spendable value while the original tx can still
     * confirm (broadcastPayout -> failPayout double-pay/refund bug).
     *
     * On a proven failure:
     *  - mixed child: settleMixedWithdrawalTx reverses the parent exactly once
     *    when no sibling confirmed;
     *  - standalone direct pool withdraw: the note is restored to UNSPENT and
     *    the pool-spend debit is reversed, plus the velocity tallies.
     */
    async failPayout(payoutId: any, reason: any) {
        const p = await prisma.poolPayout.findUnique({ where: { id: payoutId } });
        if (!p || p.status === 'CONFIRMED' || p.status === 'FAILED' || p.txHash)
            return { failed: false as const };
        const why = String(reason ?? '').slice(0, 500);
        const proof = await this.payoutBroadcastState(p);
        if (proof.state === 'confirmed') {
            await this.markPayoutConfirmed(p, proof.txHash);
            return { failed: false as const, confirmed: true as const };
        }
        if (proof.state !== 'not-sent') {
            // No proof either way: never fail, never refund.
            await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'POOL_PAYOUT_FAIL_REFUSED_UNKNOWN', entityType: 'PoolPayout', entityId: p.id, userId: p.userId, amount: p.denomination.toString(), asset: p.asset, network: p.network, details: { reason: why.slice(0, 300), note: 'broadcast outcome not proven not-sent; payout kept BROADCAST with note/debit claimed' } }).catch(() => undefined);
            return { failed: false as const, unknown: true as const };
        }
        await prisma.$transaction(async (tx) => {
            const cur = await tx.poolPayout.findUnique({ where: { id: payoutId } });
            if (!cur || cur.status === 'CONFIRMED' || cur.status === 'FAILED' || cur.txHash)
                return;
            // Conditional claim: only the caller that flips the row to FAILED
            // books the refund, so a concurrent fail/retry can never double-refund.
            const claimed = await tx.poolPayout.updateMany({
                where: { id: payoutId, status: cur.status, txHash: null },
                data: { status: 'FAILED', failureReason: why },
            });
            if (claimed.count === 0)
                return;
            if (cur.withdrawalId) {
                await settleMixedWithdrawalTx(tx, cur.withdrawalId);
            }
            else {
                await refundFailedStandalonePayoutTx(tx, cur, why);
            }
        });
        await this.maybeSettleBatch(p.batchId).catch(() => undefined);
        return { failed: true as const };
    }
    /**
     * Drive one mixed Withdrawal forward: sweep its notes, then (only when
     * every note is UNSPENT) claim them into PoolPayout children. Idempotent
     * and safe to retry: notes already SPENT with a payoutId skip the claim,
     * and payout creation is deduped by the stable per-part idempotencyKey.
     * Throws on a sweep that fails definitively (already reversed by
     * failSweepWithReversal) or stays UNKNOWN -- the caller (job) retries
     * with backoff; a definite failure parks the parent FAILED via
     * reverseMixedWithdrawalDebit.
     */
    async advanceMixedWithdrawal(withdrawalId: any) {
        const w = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
        if (!w || !w.mixed)
            return { skipped: true };
        if (w.status === 'CONFIRMED' || w.status === 'FAILED' || w.status === 'REJECTED')
            return { settled: true };
        const noteIds = w.mixingPoolNoteIds;
        if (!noteIds.length)
            throw new Error('Mixed withdrawal ' + withdrawalId + ' has no pool notes recorded');
        for (const nid of noteIds) {
            const note = await prisma.poolNote.findUnique({ where: { id: nid } });
            if (!note)
                throw new Error('Mixed withdrawal pool note vanished: ' + nid);
            if (note.status === 'SWEEPING' || note.status === 'SWEEP_FAILED') {
                try {
                    await this.sweepNoteToPool(nid);
                }
                catch (e) {
                    const fresh = await prisma.poolNote.findUnique({ where: { id: nid } });
                    if (fresh?.status === 'SWEEP_FAILED') {
                        // Definitive: the per-note reversal already restored this
                        // part's balance. Flip the parent FAILED (remaining parts'
                        // debits are handled by their own notes / the parent-sweep
                        // below) and stop -- no payout may be created.
                        await this.reverseMixedWithdrawalDebit(withdrawalId, 'mixed pool sweep definitively failed for note ' + nid).catch(() => undefined);
                        return { failed: true };
                    }
                    throw e; // UNKNOWN: stay claimed, job retries with backoff
                }
            }
        }
        // All notes settled on-chain (UNSPENT) or already spent into payouts.
        // Claim UNSPENT notes into one payout per note, deduped by stable keys.
        const created = [];
        for (let i = 0; i < noteIds.length; i++) {
            const nid = noteIds[i];
            const idem = 'mixed-withdrawal:' + withdrawalId + ':part:' + i;
            const existing = await prisma.poolPayout.findUnique({ where: { idempotencyKey: idem } });
            if (existing) {
                created.push(existing.id);
                continue;
            }
            const note = await prisma.poolNote.findUniqueOrThrow({ where: { id: nid } });
            if (note.status === 'SPENT' && note.payoutId) {
                const p = await prisma.poolPayout.findUnique({ where: { id: note.payoutId } });
                if (p) {
                    created.push(p.id);
                    continue;
                }
            }
            if (note.status !== 'UNSPENT')
                throw new Error('Mixed withdrawal note ' + nid + ' not spendable (status ' + note.status + ')');
            const requestKey = 'mixed-withdrawal:' + withdrawalId;
            const payout = await prisma.$transaction(async (tx) => {
                const claimedNote = await tx.poolNote.updateMany({ where: { id: nid, status: 'UNSPENT' }, data: { status: 'SPENT', spentAt: new Date() } });
                if (claimedNote.count === 0) {
                    const again = await tx.poolPayout.findUnique({ where: { idempotencyKey: idem } });
                    return again;
                }
                const privAdv = await getPrivacySettingsWith(tx, w.userId, w.network, w.asset);
                const p = await tx.poolPayout.create({ data: { userId: w.userId, network: w.network, asset: w.asset, denomination: note.denomination, toAddress: w.toAddress, requestKey, idempotencyKey: idem, withdrawalId, notBeforeAt: privacyNotBefore(privAdv) } });
                await tx.poolNote.update({ where: { id: nid }, data: { payoutId: p.id } });
                await ledgerTx(tx, { userId: w.userId, type: LedgerEntryType.WITHDRAWAL, account: poolAccountName(w.network, w.asset, note.denomination.toString()), counter: 'pool-payout:' + p.id, amount: note.denomination.toString(), asset: w.asset, network: w.network, txRef: p.id, idem: 'pool-spend:' + p.id, memo: 'mixed withdrawal pool payout debit (note claimed before broadcast)' });
                return p;
            });
            if (!payout)
                throw new ConflictError('Mixed withdrawal part ' + i + ' claimed concurrently - retry');
            created.push(payout.id);
        }
        if (created.length) {
            await prisma.withdrawal.update({ where: { id: withdrawalId }, data: { mixingPoolPayoutIds: created, status: w.status === 'PENDING' ? 'BROADCAST' : w.status } });
        }
        setImmediate(() => { this.maybeTriggerEpoch(w.network, w.asset).catch(() => undefined); });
        return { payouts: created };
    }
    /**
     * Reverse a mixed withdrawal when its pool ENTRY definitively failed.
     *
     * Money model (per part, minted at request time):
     *   user available  --WITHDRAWAL (pool-fund:<key>)-->  pool:<net>:<asset>:<denom>
     *   (the pool-side credit is a DEPOSIT_CREDIT to the pool account whose
     *    counter is the user account, so ledgerBalance(poolAccount) counts it
     *    and ledgerBalance(user) nets to zero for that part.)
     * A definitive sweep failure runs failSweepWithReversal per note, which
     * already books the exact inverse pair per part:
     *   ESCROW_REFUND user available (pool-fund-reversal:<noteId>)  and
     *   REVERSAL pool account       (pool-fund-credit-reversal:<noteId>).
     * So on entry failure we FAIL every remaining SWEEPING/SPENT-unsent note
     * through that same per-note routine and then flip the parent FAILED.
     * The parent gets NO additional full-amount ledger entry -- that would
     * double-credit the parts the notes already restored. Net: every part
     * ends exactly restored, pool balances never go negative.
     * Only safe before any payout confirmed/broadcast: guarded below.
     */
    async reverseMixedWithdrawalDebit(withdrawalId: any, reason: any) {
        const w0 = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
        if (!w0 || !w0.mixed || w0.status === 'CONFIRMED' || w0.status === 'FAILED' || w0.status === 'REJECTED' || w0.txHash)
            return;
        const sent = await prisma.poolPayout.findFirst({ where: { withdrawalId, OR: [{ status: 'CONFIRMED' }, { txHash: { not: null } }] }, select: { id: true } });
        if (sent)
            return; // money may have left the pool: never reverse the parent
        // Park every unsent note through the per-note reversal (idempotent).
        for (const nid of w0.mixingPoolNoteIds) {
            const note = await prisma.poolNote.findUnique({ where: { id: nid } });
            if (!note)
                continue;
            if (note.status === 'SWEEP_FAILED' || note.status === 'SWEEPING') {
                await this.failSweepWithReversal(nid, reason).catch(() => undefined);
            }
            else if (note.status === 'UNSPENT') {
                // Sweep landed but we are aborting entry: coins are in the pool hot
                // wallet with no payout. Restore the user via the same inverse pair
                // failSweepWithReversal would book (it refuses UNSPENT notes, so do
                // it here, idempotently) and park the note SWEEP_FAILED. The
                // REVERSAL offsets the pool account, keeping pool balances >= 0;
                // the physical coins left in the hot wallet are an operator item.
                await prisma.$transaction(async (tx) => {
                    const cur = await tx.poolNote.findUnique({ where: { id: nid } });
                    if (!cur || cur.status !== 'UNSPENT')
                        return;
                    // Claim the note FIRST with a status-conditional update. A
                    // concurrent /pool/withdraw that already claimed it to SPENT makes
                    // this update miss (count 0) and the whole reversal rolls back --
                    // no refund is ever booked for a note that also got a payout.
                    // (Previously: read UNSPENT, book refund, then overwrite status
                    // unconditionally -- a withdraw landing in that gap double-spent.)
                    const claimed = await tx.poolNote.updateMany({ where: { id: nid, status: 'UNSPENT' }, data: { status: 'SWEEP_FAILED' } });
                    if (claimed.count === 0)
                        return;
                    const already = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-fund-reversal:' + nid } });
                    if (!already) {
                        // Restore the full original debit (denomination + explicit
                        // network fee) for the aborted entry; reverse the pool
                        // account by the minted denomination only.
                        const refundBig = await poolFundDebitBigInt(tx, { id: cur.id, userId: cur.userId, denomination: cur.denomination, asset: cur.asset });
                        await ledgerTx(tx, { userId: cur.userId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + cur.userId + ':available', counter: 'pool-note:' + nid, amount: bigintToDecimalString(refundBig), asset: cur.asset, network: cur.network, txRef: nid, idem: 'pool-fund-reversal:' + nid, memo: 'mixed withdrawal abort after successful sweep: user debit restored (denomination + network fee; operator to reconcile stranded pool coins): ' + reason.slice(0, 100) });
                        await ledgerTx(tx, { type: LedgerEntryType.REVERSAL, account: poolAccountName(cur.network, cur.asset, cur.denomination.toString()), counter: 'pool-note:' + nid, amount: cur.denomination.toString(), asset: cur.asset, network: cur.network, txRef: nid, idem: 'pool-fund-credit-reversal:' + nid, memo: 'mixed withdrawal abort: undo pool credit for settled sweep note' });
                    }
                });
            }
            // SPENT notes have payouts; if none confirmed/broadcast the payout
            // children are handled by failPayout/settleMixedWithdrawalTx instead.
        }
        await prisma.$transaction(async (tx) => {
            const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } });
            if (!w || !w.mixed || w.status === 'CONFIRMED' || w.status === 'FAILED' || w.status === 'REJECTED' || w.txHash)
                return;
            const anySent = await tx.poolPayout.findFirst({ where: { withdrawalId, OR: [{ status: 'CONFIRMED' }, { txHash: { not: null } }] }, select: { id: true } });
            if (anySent)
                return;
            const acct = await tx.walletAccount.findUnique({ where: { id: w.walletAccountId } });
            if (acct) {
                const { usdValueScaled } = await import('../utils/withdrawalCaps.js');
                const restoredRaw = parseDecimalToBigInt(acct.dailyWithdrawn.toString()) - parseDecimalToBigInt(w.amount.toString());
                const data: { dailyWithdrawn: Prisma.Decimal; dailyWithdrawnUsd?: Prisma.Decimal } = { dailyWithdrawn: new Prisma.Decimal(restoredRaw > 0n ? bigintToDecimalString(restoredRaw) : '0') };
                const usd = usdValueScaled(w.asset, w.amount.toString());
                if (usd != null) {
                    const restoredUsd = parseDecimalToBigInt(acct.dailyWithdrawnUsd.toString()) - usd;
                    data.dailyWithdrawnUsd = new Prisma.Decimal(restoredUsd > 0n ? bigintToDecimalString(restoredUsd) : '0');
                }
                await tx.walletAccount.update({ where: { id: acct.id }, data: data });
            }
            await tx.withdrawal.update({ where: { id: withdrawalId }, data: { status: 'FAILED', failureReason: reason.slice(0, 500) } });
            await auditLog(tx, { actorId: 'system', actorRole: 'SYSTEM', action: 'MIXED_WITHDRAWAL_ENTRY_FAILED', entityType: 'Withdrawal', entityId: withdrawalId, userId: w.userId, amount: w.amount.toString(), asset: w.asset, network: w.network, details: { reason: reason.slice(0, 300) } }).catch(() => undefined);
        });
    }
    async maybeSettleBatch(batchId: any) {
        if (!batchId)
            return;
        const open = await prisma.poolPayout.count({ where: { batchId, status: { not: 'CONFIRMED' } } });
        if (open === 0)
            await prisma.mixerBatch.updateMany({ where: { id: batchId, status: 'CLOSED' }, data: { status: 'SETTLED' } });
    }
}
/**
 * Refund a DIRECT (note -> payout) pool withdrawal whose broadcast is PROVEN
 * never sent. Runs inside the caller's transaction, after the payout row was
 * conditionally flipped to FAILED. Exact inverse of PoolService.withdraw():
 *   withdraw(): note UNSPENT -> SPENT + payoutId, ledger WITHDRAWAL on
 *               pool:<net>:<asset>:<denom> (pool-spend:<payoutId>), tally booked
 *   refund:     note SPENT -> UNSPENT (payoutId/spentAt cleared), ledger
 *               ESCROW_REFUND on the pool account (pool-spend-reversal:<id>),
 *               tally restored
 * Previously only the tally was restored: the note stayed SPENT forever and
 * the user's money was silently gone. Idempotent: the note restore is a
 * conditional update on the exact state withdraw() left behind, and the
 * ledger reversal is keyed.
 */
async function refundFailedStandalonePayoutTx(tx: any, cur: any, reason: string) {
    // 1. Velocity tallies (booked at withdraw request time).
    const acct = await tx.walletAccount.findUnique({ where: { userId: cur.userId } });
    if (acct) {
        const restoredRaw = parseDecimalToBigInt(acct.dailyWithdrawn.toString()) - parseDecimalToBigInt(cur.denomination.toString());
        const data: { dailyWithdrawn: Prisma.Decimal; dailyWithdrawnUsd?: Prisma.Decimal } = { dailyWithdrawn: new Prisma.Decimal(restoredRaw > 0n ? bigintToDecimalString(restoredRaw) : '0') };
        const usd = usdValueScaled(cur.asset, cur.denomination.toString());
        if (usd != null) {
            const restoredUsd = parseDecimalToBigInt(acct.dailyWithdrawnUsd.toString()) - usd;
            data.dailyWithdrawnUsd = new Prisma.Decimal(restoredUsd > 0n ? bigintToDecimalString(restoredUsd) : '0');
        }
        await tx.walletAccount.update({ where: { userId: cur.userId }, data });
    }
    // 2. Give the user their note back -- only if it is still bound to THIS
    //    payout in SPENT state (never resurrect a note that moved on).
    const note = await tx.poolNote.findFirst({ where: { payoutId: cur.id, userId: cur.userId, status: 'SPENT' }, select: { id: true } });
    if (!note)
        return;
    const restoredNote = await tx.poolNote.updateMany({
        where: { id: note.id, payoutId: cur.id, status: 'SPENT' },
        data: { status: 'UNSPENT', payoutId: null, spentAt: null },
    });
    if (restoredNote.count !== 1)
        return;
    // 3. Undo the pool-spend debit so poolBalance matches the UNSPENT note
    //    again (without this the note is restored but unspendable: the pool
    //    account is short the denomination). Credit-type entry on the pool
    //    account reverses the WITHDRAWAL entry booked by withdraw().
    const already = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-spend-reversal:' + cur.id }, select: { id: true } });
    if (!already) {
        await ledgerTx(tx, {
            type: LedgerEntryType.ESCROW_REFUND,
            account: poolAccountName(cur.network, cur.asset, cur.denomination.toString()),
            counter: 'pool-payout:' + cur.id,
            amount: cur.denomination.toString(),
            asset: cur.asset,
            network: cur.network,
            txRef: cur.id,
            idem: 'pool-spend-reversal:' + cur.id,
            memo: 'standalone pool payout proven not broadcast: note restored UNSPENT and pool debit reversed: ' + reason.slice(0, 160),
        });
    }
    await auditLog(tx, { actorId: 'system', actorRole: 'SYSTEM', action: 'POOL_PAYOUT_FAILED_REFUNDED', entityType: 'PoolPayout', entityId: cur.id, userId: cur.userId, amount: cur.denomination.toString(), asset: cur.asset, network: cur.network, details: { reason: reason.slice(0, 300), noteId: note.id } }).catch(() => undefined);
}
/**
 * PS: settle a parent mixed Withdrawal from its PoolPayout children.
 * Called from broadcastPayout after a payout CONFIRMs. Pure bookkeeping on
 * the parent row (no coins move here), so it is safe to call repeatedly:
 * the parent flips to CONFIRMED (txHash = last payout hash) only when every
 * child is CONFIRMED, and to FAILED (with a one-time reversal in the
 * caller's tx) only when every child is terminal and at least one FAILED
 * with NONE confirmed (if some confirmed, the parent stays BROADCAST for
 * operator review -- partial money-out must never auto-reverse).
 */
export async function settleMixedWithdrawalTx(tx: any, withdrawalId: any) {
    const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } });
    if (!w || !w.mixed || w.status === 'CONFIRMED' || w.status === 'FAILED' || w.status === 'REJECTED')
        return 'pending';
    const payouts = await tx.poolPayout.findMany({ where: { withdrawalId }, select: { status: true, txHash: true } });
    if (!payouts.length || payouts.some((p: { status: string; txHash: string | null }) => p.status !== 'CONFIRMED' && p.status !== 'FAILED'))
        return 'pending';
    const confirmed = payouts.filter((p: { status: string; txHash: string | null }) => p.status === 'CONFIRMED');
    if (confirmed.length === payouts.length) {
        const lastHash = confirmed.map((p: { status: string; txHash: string | null }) => p.txHash).filter(Boolean).pop() ?? null;
        await tx.withdrawal.update({ where: { id: withdrawalId }, data: { status: 'CONFIRMED', txHash: lastHash } });
        await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'MIXED_WITHDRAWAL_CONFIRMED', entityType: 'Withdrawal', entityId: withdrawalId, userId: w.userId, amount: w.amount.toString(), asset: w.asset, network: w.network, details: { parts: payouts.length, txHash: lastHash } }).catch(() => undefined);
        return 'confirmed';
    }
    if (confirmed.length === 0) {
        // No coins left the pool: reverse the parent debit exactly once and
        // restore the velocity tallies (raw + USD), mirroring
        // failWithdrawalWithReversal. Idempotent via withdrawal-reversal:<id>.
        const already = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'withdrawal-reversal:' + w.id } });
        if (!already) {
            // Restore the FULL original debit: each part debited denomination +
            // explicit network fee at request time (pool-fund:mixed-withdrawal),
            // so the refund is the sum of those original debits (fallback:
            // requested amount when no debit rows exist in a legacy fixture).
            const noteRows = await tx.poolNote.findMany({ where: { id: { in: w.mixingPoolNoteIds ?? [] } }, select: { id: true, userId: true, denomination: true, asset: true } });
            let refundBig = 0n;
            for (const n of noteRows)
                refundBig += await poolFundDebitBigInt(tx, n);
            if (refundBig <= 0n)
                refundBig = parseDecimalToBigInt(w.amount.toString());
            await ledgerTx(tx, { userId: w.userId, type: LedgerEntryType.ESCROW_REFUND, account: 'user:' + w.userId + ':available', counter: 'withdrawal:' + w.id, amount: bigintToDecimalString(refundBig), asset: w.asset, network: w.network, txRef: w.id, idem: 'withdrawal-reversal:' + w.id, memo: 'mixed withdrawal failure reversal (all pool payouts failed before broadcast; denomination + network fee per part)' });
            const acct = await tx.walletAccount.findUnique({ where: { id: w.walletAccountId } });
            if (acct) {
                const { usdValueScaled } = await import('../utils/withdrawalCaps.js');
                const restoredRaw = parseDecimalToBigInt(acct.dailyWithdrawn.toString()) - parseDecimalToBigInt(w.amount.toString());
                const usd = usdValueScaled(w.asset, w.amount.toString());
                const data: { dailyWithdrawn: Prisma.Decimal; dailyWithdrawnUsd?: Prisma.Decimal } = { dailyWithdrawn: new Prisma.Decimal(restoredRaw > 0n ? bigintToDecimalString(restoredRaw) : '0') };
                if (usd != null) {
                    const restoredUsd = parseDecimalToBigInt(acct.dailyWithdrawnUsd.toString()) - usd;
                    data.dailyWithdrawnUsd = new Prisma.Decimal(restoredUsd > 0n ? bigintToDecimalString(restoredUsd) : '0');
                }
                await tx.walletAccount.update({ where: { id: acct.id }, data: data });
            }
        }
        await tx.withdrawal.update({ where: { id: withdrawalId }, data: { status: 'FAILED', failureReason: 'all mixed pool payouts failed before broadcast' } });
        await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'MIXED_WITHDRAWAL_FAILED_REVERSED', entityType: 'Withdrawal', entityId: withdrawalId, userId: w.userId, amount: w.amount.toString(), asset: w.asset, network: w.network, details: { reversed: !already } }).catch(() => undefined);
        return 'failed';
    }
    // Partial: some confirmed, some failed. Money already left for the
    // confirmed parts; the parent must NOT flip FAILED (that would reverse
    // the whole debit and double-spend the confirmed parts). Stay BROADCAST
    // and audit for operator review of the failed parts.
    await auditLog(prisma, { actorId: 'system', actorRole: 'SYSTEM', action: 'MIXED_WITHDRAWAL_PARTIAL', entityType: 'Withdrawal', entityId: withdrawalId, userId: w.userId, amount: w.amount.toString(), asset: w.asset, network: w.network, details: { confirmed: confirmed.length, total: payouts.length } }).catch(() => undefined);
    return 'pending';
}
export const poolService = new PoolService();
