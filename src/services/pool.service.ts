import { Network, AssetCode, Role, Prisma, LedgerEntryType, DepositStatus } from '@prisma/client';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { walletService } from './wallet.service.js';
import { chainService } from './chain.service.js';
import { sendFromUserWallet } from '../utils/signer.js';
import { poolDenominations, poolAccountName, requiredConfirmations, explorerTxUrl } from '../config/networks.js';
import { parseDecimalToBigInt, bigintToDecimalString } from '../utils/money.js';
import { canonicalAmount, amountsEqual, shuffleIds, debitExact } from '../utils/poolMath.mjs';
import { encryptField } from '../utils/cryptoField.js';
import { ledgerBalanceBigInt } from '../utils/ledger.js';
import { screenAddress } from '../utils/screen.js';
import { isValidAddressForNetwork, normalizeEvmAddress } from '../utils/address.js';
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from '../utils/errors.js';

/**
 * Custodial fixed-denomination privacy pool (NOT a trustless mixer).
 * One shared platform hot wallet per network+asset pays every payout, so
 * on-chain payouts never originate from a depositor's personal address.
 * Deposits/payouts are EXACT denominations only; payouts wait for an epoch
 * (min notes + min delay), then broadcast shuffled, one tx per payout.
 * User-facing responses never link a note to its payout or source deposit.
 * An encrypted staff-only audit record links each note to its funding
 * account for disputes (see PoolNote.auditEnc).
 */
type Actor = { id: string; role: Role };
const isStaff = (a: Actor) => a.role === Role.ADMIN || a.role === Role.MODERATOR;
export const POOL_OWNER_ID = '__pool__';

// The mixer/pool is a BUILTIN feature, always enabled (not env-gated).
function assertMixerEnabled() { /* always on */ }
function denomOf(network: Network, asset: AssetCode, amount: string): string {
  walletService.assertAssetOnNetwork(network, asset);
  const canon = canonicalAmount(amount);
  if (!poolDenominations(network, asset).some((d) => amountsEqual(d, canon))) throw new ValidationError('Amount ' + canon + ' is not a fixed pool denomination for ' + network + '/' + asset + ' (allowed: ' + poolDenominations(network, asset).join(', ') + ')');
  return canon;
}
async function ledgerTx(tx: Prisma.TransactionClient, a: { userId?: string; type: LedgerEntryType; account: string; counter?: string; amount: string; asset: AssetCode; network?: Network; txRef?: string; idem: string; memo?: string }) {
  return tx.escrowLedgerEntry.create({ data: { userId: a.userId, entryType: a.type, account: a.account, counterAccount: a.counter, amount: new Prisma.Decimal(a.amount), asset: a.asset, network: a.network, txRef: a.txRef, idempotencyKey: a.idem, memo: a.memo } });
}
async function claimBucket(tx: Prisma.TransactionClient, account: string) {
  const bucket = await tx.poolBucket.upsert({ where: { account }, update: {}, create: { account } });
  const claimed = await tx.poolBucket.updateMany({ where: { id: bucket.id, version: bucket.version }, data: { version: { increment: 1 } } });
  if (claimed.count === 0) throw new ConflictError('Concurrent pool operation - please retry');
}
async function poolBalance(client: Prisma.TransactionClient | typeof prisma, network: Network, asset: AssetCode, denom: string): Promise<bigint> {
  const acc = poolAccountName(network, asset, denom);
  return ledgerBalanceBigInt(client, { asset, network, account: acc });
}
async function walletBalanceTx(tx: Prisma.TransactionClient, userId: string, network: Network, asset: AssetCode): Promise<bigint> {
  return ledgerBalanceBigInt(tx, { userId, asset, network });
}
function publicNote(n: { id: string; network: Network; asset: AssetCode; denomination: Prisma.Decimal; commitmentHash: string; status: string; createdAt: Date }) {
  return { id: n.id, network: n.network, asset: n.asset, denomination: n.denomination.toString(), commitmentHash: n.commitmentHash, status: n.status, createdAt: n.createdAt };
}
function publicPayout(p: { id: string; network: Network; asset: AssetCode; denomination: Prisma.Decimal; toAddress: string; status: string; txHash: string | null; queuedAt: Date; broadcastAt: Date | null; createdAt: Date }) {
  return { id: p.id, network: p.network, asset: p.asset, denomination: p.denomination.toString(), toAddress: p.toAddress, status: p.status, txHash: p.txHash, queuedAt: p.queuedAt, broadcastAt: p.broadcastAt, createdAt: p.createdAt };
}

export async function mintPoolNoteTx(tx: Prisma.TransactionClient, a: { userId: string; network: Network; asset: AssetCode; denom: string; source: 'deposit' | 'balance'; depositIntentId?: string; txHash?: string; fundKey?: string }) {
  const commitmentHash = 'poolcommit:' + createHash('sha256').update(['pool-note', a.network, a.asset, a.denom, randomUUID(), randomBytes(16).toString('hex')].join(':')).digest('hex');
  const auditEnc = encryptField(JSON.stringify({ userId: a.userId, source: a.source, depositIntentId: a.depositIntentId ?? null, txHash: a.txHash ?? null, fundKey: a.fundKey ?? null }));
  return tx.poolNote.create({ data: { userId: a.userId, network: a.network, asset: a.asset, denomination: new Prisma.Decimal(a.denom), commitmentHash, depositIntentId: a.depositIntentId, auditEnc } });
}

export async function creditPoolDepositTx(tx: Prisma.TransactionClient, a: { intentId: string; userId: string; txHash: string; network: Network; asset: AssetCode; receivedAmount: string; confirmations: number }) {
  const denom = canonicalAmount(a.receivedAmount);
  const existing = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-deposit:' + a.network + ':' + a.txHash } });
  if (existing) return { duplicate: true };
  const account = poolAccountName(a.network, a.asset, denom);
  await claimBucket(tx, account);
  await ledgerTx(tx, { userId: a.userId, type: LedgerEntryType.DEPOSIT_CREDIT, account, counter: 'deposit:' + a.txHash, amount: denom, asset: a.asset, network: a.network, txRef: a.txHash, idem: 'pool-deposit:' + a.network + ':' + a.txHash, memo: 'pool deposit credit (fixed denomination)' });
  const note = await mintPoolNoteTx(tx, { userId: a.userId, network: a.network, asset: a.asset, denom, source: 'deposit', depositIntentId: a.intentId, txHash: a.txHash });
  await tx.depositIntent.update({ where: { id: a.intentId }, data: { status: DepositStatus.CREDITED, receivedAmount: new Prisma.Decimal(denom), txHash: a.txHash, confirmations: a.confirmations, requiredConfirmations: requiredConfirmations(a.network), explorerUrl: explorerTxUrl(a.network, a.txHash), creditedAt: new Date() } });
  return { credited: true, noteId: note.id, denomination: denom };
}

export class PoolService {
  async depositIntent(userId: string, network: Network, asset: AssetCode, denomination: string) {
    assertMixerEnabled();
    const denom = denomOf(network, asset, denomination);
    await prisma.walletAccount.upsert({ where: { userId }, update: {}, create: { userId } });
    const poolAddress = await walletService.providerRef.deriveAddress(POOL_OWNER_ID, network, asset, 0);
    screenAddress(network, poolAddress);
    const intent = await prisma.depositIntent.create({ data: { userId, network, asset, kind: 'POOL', expectedAmount: new Prisma.Decimal(denom), requiredConfirmations: requiredConfirmations(network), expiresAt: new Date(Date.now() + env.DEPOSIT_EXPIRY_MINUTES * 60000) } });
    return { poolAddress, depositAddress: poolAddress, intentId: intent.id, network, asset, denomination: denom, kind: 'POOL' };
  }

  async fundFromBalance(userId: string, input: { network: Network; asset: AssetCode; denomination: string; idempotencyKey: string }) {
    assertMixerEnabled();
    const denom = denomOf(input.network, input.asset, input.denomination);
    const account = poolAccountName(input.network, input.asset, denom);
    return prisma.$transaction(async (tx) => {
      const dupLedger = await tx.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-fund:' + input.idempotencyKey } });
      if (dupLedger) {
        const note = dupLedger.txRef ? await tx.poolNote.findUnique({ where: { id: dupLedger.txRef } }) : null;
        if (!note || note.userId !== userId) throw new ValidationError('idempotencyKey already used by another account');
        return { duplicate: true, note: publicNote(note) };
      }
      const acct = await tx.walletAccount.upsert({ where: { userId }, update: {}, create: { userId } });
      const claimed = await tx.walletAccount.updateMany({ where: { id: acct.id, version: acct.version, status: 'ACTIVE' }, data: { version: { increment: 1 } } });
      if (claimed.count === 0) throw new ConflictError('Concurrent wallet operation - please retry');
      const bal = await walletBalanceTx(tx, userId, input.network, input.asset);
      if (bal < parseDecimalToBigInt(denom)) throw new ValidationError('Insufficient balance: have ' + bigintToDecimalString(bal) + ' need ' + denom);
      await claimBucket(tx, account);
      const note = await mintPoolNoteTx(tx, { userId, network: input.network, asset: input.asset, denom, source: 'balance', fundKey: input.idempotencyKey });
      await ledgerTx(tx, { userId, type: LedgerEntryType.WITHDRAWAL, account: 'user:' + userId + ':available', counter: 'pool-note:' + note.id, amount: denom, asset: input.asset, network: input.network, txRef: note.id, idem: 'pool-fund:' + input.idempotencyKey, memo: 'balance to pool note (claim before mint)' });
      await ledgerTx(tx, { type: LedgerEntryType.DEPOSIT_CREDIT, account, counter: 'user:' + userId + ':available', amount: denom, asset: input.asset, network: input.network, txRef: note.id, idem: 'pool-fund-credit:' + input.idempotencyKey, memo: 'pool credit from user balance' });
      return { note: publicNote(note) };
    });
  }

  async myNotes(userId: string) {
    assertMixerEnabled();
    const notes = await prisma.poolNote.findMany({ where: { userId, status: 'UNSPENT' }, orderBy: { createdAt: 'asc' }, take: 500 });
    const combos = new Set<string>();
    for (const n of notes) combos.add(n.network + ':' + n.asset + ':' + n.denomination.toString());
    const stats = [];
    for (const key of combos) {
      const parts = key.split(':');
      const network = parts[0] as Network; const asset = parts[1] as AssetCode; const denom = parts[2] as string;
      const bal = await poolBalance(prisma, network, asset, denom);
      const count = await prisma.poolNote.count({ where: { network, asset, denomination: new Prisma.Decimal(denom), status: 'UNSPENT' } });
      stats.push({ network, asset, denomination: denom, unspentNotes: count, poolBalance: bigintToDecimalString(bal) });
    }
    return { notes: notes.map(publicNote), poolStats: stats };
  }

  async withdraw(userId: string, input: { network: Network; asset: AssetCode; denomination: string; noteIds?: string[]; toAddress: string; idempotencyKey: string }) {
    assertMixerEnabled();
    const denom = denomOf(input.network, input.asset, input.denomination);
    if (!isValidAddressForNetwork(input.network, input.toAddress)) throw new ValidationError('Invalid destination address for ' + input.network);
    if (input.network === Network.ETHEREUM || input.network === Network.BSC || input.network === Network.SEPOLIA) input = { ...input, toAddress: normalizeEvmAddress(input.toAddress) };
    screenAddress(input.network, input.toAddress);
    const account = poolAccountName(input.network, input.asset, denom);
    const requestKey = 'pool-withdraw:' + input.idempotencyKey;
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.poolPayout.findMany({ where: { requestKey } });
      if (existing.length) {
        if (existing[0]!.userId !== userId) throw new ValidationError('idempotencyKey already used by another account');
        return { duplicate: true, payouts: existing.map(publicPayout) };
      }
      await claimBucket(tx, account);
      let ids: string[] = input.noteIds && input.noteIds.length ? Array.from(new Set(input.noteIds)) : [];
      if (!ids.length) {
        const mine = await tx.poolNote.findMany({ where: { userId, network: input.network, asset: input.asset, denomination: new Prisma.Decimal(denom), status: 'UNSPENT' }, orderBy: { createdAt: 'asc' }, take: 100, select: { id: true } });
        ids = mine.map((n) => n.id);
      }
      if (!ids.length) throw new ValidationError('No unspent notes of denomination ' + denom + ' to spend');
      let poolBal = await poolBalance(tx, input.network, input.asset, denom);
      for (let i = 0; i < ids.length; i++) { const next = debitExact(poolBal, denom); if (next === null) throw new ValidationError('Insufficient pool balance for denomination ' + denom); poolBal = next; }
      const claimed = await tx.poolNote.updateMany({ where: { id: { in: ids }, userId, network: input.network, asset: input.asset, denomination: new Prisma.Decimal(denom), status: 'UNSPENT' }, data: { status: 'SPENT', spentAt: new Date() } });
      if (claimed.count !== ids.length) throw new ValidationError('One or more notes are not spendable (already spent, wrong denomination, or not yours)');
      const payouts = [];
      for (let i = 0; i < ids.length; i++) {
        const p = await tx.poolPayout.create({ data: { userId, network: input.network, asset: input.asset, denomination: new Prisma.Decimal(denom), toAddress: input.toAddress, requestKey, idempotencyKey: requestKey + ':' + i } });
        await tx.poolNote.update({ where: { id: ids[i] }, data: { payoutId: p.id } });
        await ledgerTx(tx, { userId, type: LedgerEntryType.WITHDRAWAL, account, counter: 'pool-payout:' + p.id, amount: denom, asset: input.asset, network: input.network, txRef: p.id, idem: 'pool-spend:' + p.id, memo: 'pool payout debit (note claimed before broadcast)' });
        payouts.push(p);
      }
      return { payouts: payouts.map(publicPayout) };
    });
    setImmediate(() => { this.maybeTriggerEpoch(input.network, input.asset).catch(() => undefined); });
    return result;
  }

  async myPayout(id: string, userId: string) {
    assertMixerEnabled();
    const p = await prisma.poolPayout.findUnique({ where: { id } });
    if (!p || p.userId !== userId) throw new NotFoundError('Pool withdrawal not found');
    return publicPayout(p);
  }

  private async epochReady(network: Network, asset: AssetCode): Promise<{ ready: boolean; queued: number; reason?: string }> {
    const queued = await prisma.poolPayout.count({ where: { network, asset, status: 'QUEUED' } });
    if (queued < env.MIXER_MIN_EPOCH_NOTES) return { ready: false, queued, reason: 'Only ' + queued + ' queued payout(s); need MIXER_MIN_EPOCH_NOTES=' + env.MIXER_MIN_EPOCH_NOTES };
    const oldest = await prisma.poolPayout.findFirst({ where: { network, asset, status: 'QUEUED' }, orderBy: { queuedAt: 'asc' } });
    if (oldest && oldest.queuedAt.getTime() + env.MIXER_MIN_DELAY_SEC * 1000 > Date.now()) return { ready: false, queued, reason: 'MIXER_MIN_DELAY_SEC=' + env.MIXER_MIN_DELAY_SEC + ' has not elapsed since oldest queued payout' };
    return { ready: true, queued };
  }

  async maybeTriggerEpoch(network: Network, asset: AssetCode) {
    const r = await this.epochReady(network, asset);
    if (!r.ready) return null;
    return this.settleEpoch({ id: 'system', role: Role.ADMIN }, network, asset, false);
  }

  async settleEpoch(actor: Actor, network: Network, asset: AssetCode, force = false) {
    assertMixerEnabled();
    walletService.assertAssetOnNetwork(network, asset);
    if (actor.id !== 'system' && !isStaff(actor)) throw new ForbiddenError('Staff only');
    if (!force) { const r = await this.epochReady(network, asset); if (!r.ready) throw new ValidationError('Epoch not ready: ' + r.reason); }
    const seed = randomBytes(32);
    const claimed = await prisma.$transaction(async (tx) => {
      const queued = await tx.poolPayout.findMany({ where: { network, asset, status: 'QUEUED' }, orderBy: { queuedAt: 'asc' }, take: 1000 });
      if (!queued.length) throw new ValidationError('No queued pool payouts for ' + network + '/' + asset);
      const batch = await tx.mixerBatch.create({ data: { network, asset, shuffleSeed: seed.toString('hex') } });
      const order = shuffleIds(queued.map((p) => p.id), seed);
      let total = 0n;
      const byId = new Map(queued.map((p) => [p.id, p]));
      for (const pid of order) {
        const upd = await tx.poolPayout.updateMany({ where: { id: pid, status: 'QUEUED' }, data: { status: 'BROADCAST', batchId: batch.id, broadcastAt: new Date() } });
        if (upd.count === 0) throw new ConflictError('Payout ' + pid + ' claimed concurrently');
        total += parseDecimalToBigInt(byId.get(pid)!.denomination.toString());
      }
      await tx.mixerBatch.update({ where: { id: batch.id }, data: { status: 'CLOSED', totalAmount: new Prisma.Decimal(bigintToDecimalString(total)), itemCount: order.length } });
      return { batchId: batch.id, order, total: bigintToDecimalString(total) };
    });
    for (const pid of claimed.order) await prisma.backgroundJob.create({ data: { type: 'BROADCAST_POOL_PAYOUT', payload: { payoutId: pid } as never } });
    const batch = await prisma.mixerBatch.findUniqueOrThrow({ where: { id: claimed.batchId }, include: { payouts: true } });
    return { ...batch, payouts: batch.payouts.map(publicPayout) };
  }

  async listEpochs() {
    assertMixerEnabled();
    const rows = await prisma.mixerBatch.findMany({ orderBy: { createdAt: 'desc' }, take: 100, include: { payouts: true } });
    return rows.map((b) => ({ ...b, payouts: b.payouts.map(publicPayout) }));
  }

  async broadcastPayout(payoutId: string) {
    const p = await prisma.poolPayout.findUnique({ where: { id: payoutId } });
    if (!p) throw new NotFoundError('Pool payout not found');
    if (p.status === 'CONFIRMED' && p.txHash) return { duplicate: true };
    screenAddress(p.network, p.toAddress);
    if (p.txHash) {
      const v = await chainService.verifyTx(p.network, p.txHash, p.asset).catch(() => null);
      if (!v) throw new Error('Existing pool payout txHash could not be re-verified; refusing to resend');
      await prisma.poolPayout.update({ where: { id: payoutId }, data: { status: 'CONFIRMED' } });
      await this.maybeSettleBatch(p.batchId);
      return { duplicate: true };
    }
    if (env.CHAIN_PROVIDER !== 'real' || !env.SIGNER_ENABLED) {
      throw new Error('Pool broadcast requires CHAIN_PROVIDER=real and SIGNER_ENABLED=true');
    }
    const txHash = await sendFromUserWallet({ fromUserId: POOL_OWNER_ID, network: p.network, asset: p.asset, amount: p.denomination.toString(), toAddress: p.toAddress, correlationId: "pool_" + payoutId });
    await prisma.poolPayout.update({ where: { id: payoutId }, data: { status: 'CONFIRMED', txHash, broadcastAt: p.broadcastAt ?? new Date() } });
    await this.maybeSettleBatch(p.batchId);
    return { txHash };
  }

  private async maybeSettleBatch(batchId: string | null) {
    if (!batchId) return;
    const open = await prisma.poolPayout.count({ where: { batchId, status: { not: 'CONFIRMED' } } });
    if (open === 0) await prisma.mixerBatch.updateMany({ where: { id: batchId, status: 'CLOSED' }, data: { status: 'SETTLED' } });
  }
}
export const poolService = new PoolService();