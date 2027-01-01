-- Running ledger balances, maintained in the same transaction as every
-- EscrowLedgerEntry write. Replaces per-read SUM over the whole ledger.
CREATE TABLE "LedgerBalance" (
    "id" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "asset" "AssetCode" NOT NULL,
    "network" "Network" NOT NULL,
    "balance" DECIMAL(36,18) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LedgerBalance_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LedgerBalance_account_asset_network_key" ON "LedgerBalance"("account", "asset", "network");
CREATE INDEX "LedgerBalance_network_asset_idx" ON "LedgerBalance"("network", "asset");

-- Backfill from the existing ledger with the account-side sign convention:
-- credit entry types add, everything else subtracts; only the "account" side
-- counts (counterAccount is a memo). Rows without a network are excluded:
-- every balance read filters by network, so they never contributed.
INSERT INTO "LedgerBalance" ("id", "account", "asset", "network", "balance", "createdAt", "updatedAt")
SELECT
    gen_random_uuid()::text,
    "account",
    "asset",
    "network",
    SUM(CASE WHEN "entryType"::text IN ('DEPOSIT_CREDIT', 'ESCROW_RELEASE', 'ESCROW_REFUND') THEN "amount" ELSE -"amount" END),
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "EscrowLedgerEntry"
WHERE "network" IS NOT NULL
GROUP BY "account", "asset", "network";
