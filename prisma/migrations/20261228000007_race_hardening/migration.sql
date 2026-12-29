-- Production hardening migration (custody race conditions, velocity, audit trail).
-- Additive only: no existing rows are modified or deleted.

-- ISSUE 1: at most one CREDITED intent per order (defense in depth on top of
-- Serializable transactions + FOR UPDATE + ledger idempotency unique key).
CREATE UNIQUE INDEX IF NOT EXISTS "deposit_intent_order_credited_unique"
  ON "DepositIntent" ("orderId")
  WHERE status = 'CREDITED' AND "orderId" IS NOT NULL;

-- ISSUE 2: claim-first withdrawal broadcast metadata.
ALTER TABLE "Withdrawal" ADD COLUMN IF NOT EXISTS "broadcastClaimedAt" TIMESTAMP(3);
ALTER TABLE "Withdrawal" ADD COLUMN IF NOT EXISTS "broadcastAttempts" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "Withdrawal_status_updatedAt_idx"
  ON "Withdrawal" ("status", "updatedAt");

-- ISSUE 6: per-transaction and rolling 24h withdrawal velocity limits on WalletAccount.
ALTER TABLE "WalletAccount" ADD COLUMN IF NOT EXISTS "dailyWithdrawn" DECIMAL(36,18) NOT NULL DEFAULT 0;
ALTER TABLE "WalletAccount" ADD COLUMN IF NOT EXISTS "dailyWindowStart" TIMESTAMP(3);
ALTER TABLE "WalletAccount" ADD COLUMN IF NOT EXISTS "dailyLimit" DECIMAL(36,18) NOT NULL DEFAULT 10000;
ALTER TABLE "WalletAccount" ADD COLUMN IF NOT EXISTS "txLimit" DECIMAL(36,18) NOT NULL DEFAULT 1000;

-- ISSUE 6: append-only structured audit log for every ledger write, release,
-- dispute resolution, payout address change and reconciliation action.
CREATE TABLE IF NOT EXISTS "AuditLog" (
  "id" TEXT NOT NULL,
  "actorId" TEXT,
  "actorRole" TEXT,
  "action" TEXT NOT NULL,
  "entityType" TEXT NOT NULL,
  "entityId" TEXT,
  "userId" TEXT,
  "orderId" TEXT,
  "ledgerEntryId" TEXT,
  "amount" DECIMAL(36,18),
  "asset" "AssetCode",
  "network" "Network",
  "details" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "AuditLog_createdAt_idx" ON "AuditLog" ("createdAt" DESC);
CREATE INDEX IF NOT EXISTS "AuditLog_entity_idx" ON "AuditLog" ("entityType", "entityId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "AuditLog_userId_createdAt_idx" ON "AuditLog" ("userId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "AuditLog_orderId_createdAt_idx" ON "AuditLog" ("orderId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "AuditLog_action_createdAt_idx" ON "AuditLog" ("action", "createdAt" DESC);
