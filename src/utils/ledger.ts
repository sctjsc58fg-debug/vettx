import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { parseDecimalToBigInt, bigintToDecimalString } from './money.js';
import { ConflictError, ForbiddenError } from './errors.js';

/**
 * Account-side ledger balances. A row contributes to an account's
 * balance ONLY when that account is its `account` side: credit types
 * (DEPOSIT_CREDIT/ESCROW_RELEASE/ESCROW_REFUND) add, all others subtract.
 * The counterAccount side NEVER counts -- it is a memo of the other leg.
 * The old side-blind version summed rows where account OR counterAccount
 * matched (with the account-side sign), so any credit-type row naming
 * user:<id>:available as the COUNTER minted spendable balance (pool
 * funding credits), and non-credit rows like ESCROW_LOCK (counter =
 * user available) double-debited the user. Pool accounts follow the same
 * convention: the pool credit row carries account = pool:<...> (adds),
 * the user debit row carries account = user:<id>:available (subtracts).
 * BigInt conversion via the 10^18-scale parser is exact (no floats).
 */
export type LedgerClient = Prisma.TransactionClient | PrismaClient;

// Counter-side rows NEVER affect the account's balance: the counter is a
// memo of where the other side went, and the sign convention is defined
// by the account side only. (The old code summed both sides with the
// account-side sign, minting balance from counter-side credits AND
// double-debiting counter-side non-credits.)
const CREDIT_TYPES = "'DEPOSIT_CREDIT','ESCROW_RELEASE','ESCROW_REFUND'";

const CREDIT_TYPE_NAMES = new Set(['DEPOSIT_CREDIT', 'ESCROW_RELEASE', 'ESCROW_REFUND']);

/** Signed account-side delta for a ledger entry: credits add, everything else subtracts. */
export function ledgerSignedDeltaBigInt(entryType: string, amount: string | bigint): bigint {
  const amt = typeof amount === 'bigint' ? amount : parseDecimalToBigInt(amount);
  return CREDIT_TYPE_NAMES.has(entryType) ? amt : -amt;
}

/**
 * Legacy full-ledger SUM. Only used as a fallback when no LedgerBalance row
 * exists yet (rows written before the backfill/migration, or test fixtures
 * inserted directly), and to seed that row on the first writer update.
 */
async function legacyLedgerSumBigInt(
  client: LedgerClient,
  where: { userId?: string; asset: string; network?: string; account?: string },
  target: string,
): Promise<bigint> {
  const conds: Prisma.Sql[] = [Prisma.sql`"asset"::text = ${where.asset}`];
  if (where.network) conds.push(Prisma.sql`"network"::text = ${where.network}`);
  // User balances are scoped to rows owned by that user; explicit account
  // balances (pool:<net>:<asset>:<denom>) span all users by design.
  if (where.userId && !where.account) conds.push(Prisma.sql`"userId" = ${where.userId}`);
  conds.push(Prisma.sql`"account" = ${target}`);
  const rows = await client.$queryRaw<Array<{ bal: unknown }>>(Prisma.sql`
    SELECT COALESCE(SUM(CASE WHEN "entryType"::text IN (${Prisma.raw(CREDIT_TYPES)}) THEN "amount" ELSE -"amount" END), 0) AS bal
    FROM "EscrowLedgerEntry"
    WHERE ${Prisma.join(conds, ' AND ')}
  `);
  return parseDecimalToBigInt(String(rows[0]?.bal ?? '0'));
}

/**
 * O(1) balance read from the LedgerBalance table (maintained in the same
 * transaction as every ledger write). Falls back to summing the ledger only
 * when no row exists for the key (pre-migration rows / direct test fixtures).
 */
export async function ledgerBalanceBigInt(
  client: LedgerClient,
  where: { userId?: string; asset: string; network?: string; account?: string; userIdForAccount?: boolean },
): Promise<bigint> {
  const target = where.account ?? (where.userId ? 'user:' + where.userId + ':available' : null);
  if (!target) throw new Error('ledgerBalanceBigInt requires account or userId');
  if (where.network) {
    const row = await client.ledgerBalance.findUnique({
      where: {
        account_asset_network: {
          account: target,
          asset: where.asset as any,
          network: where.network as any,
        },
      },
      select: { balance: true },
    });
    if (row) return parseDecimalToBigInt(row.balance.toString());
  }
  return legacyLedgerSumBigInt(client, where, target);
}

/**
 * Apply a signed balance delta for one account in the CALLER'S transaction.
 * The ledger entry write and this balance update commit or roll back together.
 *
 *  - Existing row: single atomic UPDATE ... SET balance = balance + delta
 *    (row lock held to commit), so concurrent writers never lose updates.
 *  - Missing row: seed from the ledger, then INSERT ... ON CONFLICT DO UPDATE
 *    adding only our delta. PRECONDITION: the caller has already inserted the
 *    ledger row(s) for this delta in the same transaction, so the legacy SUM
 *    already includes them and equals the account's true balance after this
 *    delta (it must NOT be added again). If a concurrent transaction inserted
 *    the balance row first, the winner's seed contains its own rows only and
 *    our delta is added on top exactly once by the ON CONFLICT branch.
 *  - No network: skipped. Every balance read filters by network, and the
 *    balance table's unique key requires it, so such rows never contributed.
 */
export async function applyLedgerBalanceDeltaTx(
  client: LedgerClient,
  delta: { account: string; asset: string; network?: string | null; signedDeltaBig: bigint },
): Promise<bigint | null> {
  const { account, asset, network, signedDeltaBig } = delta;
  if (!network) return null;
  const deltaStr = bigintToDecimalString(signedDeltaBig);
  const updated = await client.$queryRaw<Array<{ balance: unknown }>>(Prisma.sql`
    UPDATE "LedgerBalance"
    SET "balance" = "balance" + (${deltaStr})::numeric, "updatedAt" = NOW()
    WHERE "account" = ${account} AND "asset" = CAST(${asset} AS "AssetCode") AND "network" = CAST(${network} AS "Network")
    RETURNING "balance"
  `);
  if (updated.length) return parseDecimalToBigInt(String(updated[0]!.balance));
  const legacy = await client.$queryRaw<Array<{ bal: unknown }>>(Prisma.sql`
    SELECT COALESCE(SUM(CASE WHEN "entryType"::text IN (${Prisma.raw(CREDIT_TYPES)}) THEN "amount" ELSE -"amount" END), 0) AS bal
    FROM "EscrowLedgerEntry"
    WHERE "account" = ${account} AND "asset"::text = ${asset} AND "network"::text = ${network}
  `);
  // The delta's own ledger row(s) were inserted by the caller in this same
  // transaction, so this SUM already reflects them: it is the seeded balance
  // as-is. (Adding signedDeltaBig here double-counted every first write.)
  const seeded = parseDecimalToBigInt(String(legacy[0]?.bal ?? '0'));
  const upserted = await client.$queryRaw<Array<{ balance: unknown }>>(Prisma.sql`
    INSERT INTO "LedgerBalance" ("id", "account", "asset", "network", "balance", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${account}, CAST(${asset} AS "AssetCode"), CAST(${network} AS "Network"), (${bigintToDecimalString(seeded)})::numeric, NOW(), NOW())
    ON CONFLICT ("account", "asset", "network") DO UPDATE
    SET "balance" = "LedgerBalance"."balance" + (${deltaStr})::numeric, "updatedAt" = NOW()
    RETURNING "balance"
  `);
  return parseDecimalToBigInt(String(upserted[0]?.balance ?? '0'));
}

/**
 * Shared ledger writer: inserts the EscrowLedgerEntry row and updates the
 * LedgerBalance table in the SAME caller transaction (escrow passes an
 * orderId, pool rows are not order-linked). O(1) reads can never drift from
 * the ledger (both commit or roll back together).
 */
export async function writeLedgerEntryTx(tx: any, args: any) {
  const entry = await tx.escrowLedgerEntry.create({ data: { orderId: args.orderId, userId: args.userId, entryType: args.type, account: args.account, counterAccount: args.counter, amount: new Prisma.Decimal(args.amount), asset: args.asset, network: args.network, txRef: args.txRef, idempotencyKey: args.idem, balanceAfter: args.balanceAfter ? new Prisma.Decimal(args.balanceAfter) : undefined, memo: args.memo } });
  await applyLedgerBalanceDeltaTx(tx, { account: args.account, asset: args.asset, network: args.network, signedDeltaBig: ledgerSignedDeltaBigInt(args.type, args.amount) });
  return entry;
}

/** Apply several signed deltas (may share a key; each is added exactly once). */
export async function applyLedgerBalanceDeltasTx(
  client: LedgerClient,
  deltas: Array<{ account: string; asset: string; network?: string | null; signedDeltaBig: bigint }>,
): Promise<void> {
  for (const d of deltas) await applyLedgerBalanceDeltaTx(client, d);
}

/**
 * THE shared wallet debit lock. Every path that spends a user's available
 * balance (escrow fundOrderFromBalance, pool fundFromBalance, withdrawals)
 * MUST call this inside its transaction, before reading the balance.
 *
 * Why: fundOrderFromBalance relied on serializable isolation alone and
 * never bumped WalletAccount.version, while pool.fundFromBalance used a
 * plain (read-committed) transaction with an optimistic version check.
 * Run concurrently under read-committed, both could read the same balance
 * and both debit it -- a double spend.
 *
 * Takes SELECT ... FOR UPDATE on the WalletAccount row (the one row every
 * debit of this user contends on), verifies ACTIVE, and bumps version.
 * The row lock is held to commit, so concurrent debits queue here and then
 * re-read the ledger balance with the first debit visible. The version
 * bump also makes optimistic updateMany(version=...) claims conflict
 * instead of silently passing. Ensure the row exists first (upsert);
 * fails closed if missing.
 */
export async function lockWalletAccountTx(tx: LedgerClient, userId: string): Promise<{ id: string; version: number; status: string }> {
  const rows = await tx.$queryRaw<Array<{ id: string; version: number; status: string }>>(
    Prisma.sql`SELECT "id", "version", "status"::text AS "status" FROM "WalletAccount" WHERE "userId" = ${userId} FOR UPDATE`,
  );
  const acct = rows[0];
  if (!acct) throw new ConflictError('Wallet account not found for lock; retry');
  if (acct.status !== 'ACTIVE') throw new ForbiddenError('Wallet account is not active');
  const bumped = await tx.walletAccount.updateMany({
    where: { id: acct.id, version: acct.version, status: 'ACTIVE' },
    data: { version: { increment: 1 } },
  });
  if (bumped.count === 0) throw new ConflictError('Concurrent wallet operation - please retry');
  return { id: acct.id, version: acct.version + 1, status: acct.status };
}