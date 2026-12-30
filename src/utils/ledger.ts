import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { parseDecimalToBigInt } from './money.js';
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

export async function ledgerBalanceBigInt(
  client: LedgerClient,
  where: { userId?: string; asset: string; network?: string; account?: string; userIdForAccount?: boolean },
): Promise<bigint> {
  const target = where.account ?? (where.userId ? 'user:' + where.userId + ':available' : null);
  if (!target) throw new Error('ledgerBalanceBigInt requires account or userId');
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