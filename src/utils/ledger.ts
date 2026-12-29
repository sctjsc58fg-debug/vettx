import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { parseDecimalToBigInt } from './money.js';

/**
 * Ledger balance computed in SQL (SUM) instead of loading every ledger row
 * into the Node process. Semantics match the previous in-JS scan: credit
 * entry types (DEPOSIT_CREDIT / ESCROW_RELEASE / ESCROW_REFUND) add, every
 * other entry type subtracts, for rows touching the account on either side.
 * Amounts are Decimal(36,18); SUM returns numeric, converted via the
 * 10^18-scale BigInt parser (exact, no floats).
 */
export type LedgerClient = Prisma.TransactionClient | PrismaClient;

export async function ledgerBalanceBigInt(
  client: LedgerClient,
  where: { userId?: string; asset: string; network?: string; account?: string },
): Promise<bigint> {
  const conds: Prisma.Sql[] = [Prisma.sql`"asset"::text = ${where.asset}`];
  if (where.network) conds.push(Prisma.sql`"network"::text = ${where.network}`);
  if (where.userId) conds.push(Prisma.sql`"userId" = ${where.userId}`);
  if (where.account) {
    conds.push(Prisma.sql`("account" = ${where.account} OR "counterAccount" = ${where.account})`);
  } else if (where.userId) {
    const ua = 'user:' + where.userId + ':available';
    conds.push(Prisma.sql`("account" = ${ua} OR "counterAccount" = ${ua})`);
  }
  const rows = await client.$queryRaw<Array<{ bal: unknown }>>(Prisma.sql`
    SELECT COALESCE(SUM(CASE WHEN "entryType"::text IN ('DEPOSIT_CREDIT','ESCROW_RELEASE','ESCROW_REFUND') THEN "amount" ELSE -"amount" END), 0) AS bal
    FROM "EscrowLedgerEntry"
    WHERE ${Prisma.join(conds, ' AND ')}
  `);
  return parseDecimalToBigInt(String(rows[0]?.bal ?? '0'));
}