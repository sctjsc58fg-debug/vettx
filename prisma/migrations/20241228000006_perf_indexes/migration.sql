-- Performance/security hardening indexes (2026 security+perf audit):
-- 1) Ledger balance aggregation now runs as SQL SUM filtered by
--    userId/asset/network/account; the composite index matches that access.
-- 2) Pool epoch settlement scans QUEUED payouts by network+asset+queuedAt.
-- 3) Deposit-intent matching scans open intents by user/network/asset/status.
CREATE INDEX IF NOT EXISTS "EscrowLedgerEntry_userId_asset_network_account_idx"
  ON "EscrowLedgerEntry"("userId", "asset", "network", "account");
CREATE INDEX IF NOT EXISTS "EscrowLedgerEntry_account_asset_network_idx"
  ON "EscrowLedgerEntry"("account", "asset", "network");
CREATE INDEX IF NOT EXISTS "PoolPayout_network_asset_status_queuedAt_idx"
  ON "PoolPayout"("network", "asset", "status", "queuedAt");
CREATE INDEX IF NOT EXISTS "DepositIntent_user_network_asset_status_createdAt_idx"
  ON "DepositIntent"("userId", "network", "asset", "status", "createdAt");