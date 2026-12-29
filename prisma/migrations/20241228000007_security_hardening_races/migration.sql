-- Security hardening: prevent double-credit of the same order deposit
-- and support safer withdrawal claim states.

-- Only one CREDITED deposit intent per order
CREATE UNIQUE INDEX IF NOT EXISTS "deposit_intent_order_credited_unique"
ON "DepositIntent" ("orderId")
WHERE status = 'CREDITED' AND "orderId" IS NOT NULL;

-- Faster lookup for reconciliation of stuck broadcasts
CREATE INDEX IF NOT EXISTS "withdrawal_broadcast_stuck_idx"
ON "Withdrawal" ("status", "updatedAt")
WHERE status = 'BROADCAST' AND "txHash" IS NULL;

-- Faster lookup for auto-release candidates
CREATE INDEX IF NOT EXISTS "order_auto_release_idx"
ON "Order" ("status", "autoReleaseAt")
WHERE status = 'FIAT_SENT' AND "autoReleaseAt" IS NOT NULL;
