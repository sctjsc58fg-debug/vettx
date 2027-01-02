/**
 * Database clients for the signer process.
 *
 * The signer holds TWO credentials in production:
 *   - SIGNER_DATABASE_URL: the signer's own role (signer_app), which is the
 *     only role allowed to write the signer's tables (SignerAuthorization,
 *     SignerDailySpend, SignerBroadcast). The API/worker role has no
 *     privileges on those tables, so DB write access from the API side
 *     cannot forge approvals, spend limits or broadcast records.
 *   - DATABASE_URL: the signer's read-only business role. verifySendRecord
 *     reads withdrawals / orders / pool records directly with it and never
 *     writes business tables; it does not trust a payload the API merely
 *     claims.
 * When SIGNER_DATABASE_URL is unset (dev / single-schema tests) both clients
 * fall back to DATABASE_URL.
 */
import { PrismaClient } from '@prisma/client';

const signerUrl = process.env.SIGNER_DATABASE_URL || process.env.DATABASE_URL;

/** Signer-owned state (authorizations, daily spend, broadcasts). */
export const signerDb = new PrismaClient({
  log: ['error'],
  ...(signerUrl ? { datasources: { db: { url: signerUrl } } } : {}),
});

/** Read-only access to API business records (withdrawals, orders, pool). */
export const businessDb = new PrismaClient({ log: ['error'] });
