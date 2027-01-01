-- Split jobs into submit vs confirm lanes, routed per chain.
ALTER TABLE "BackgroundJob" ADD COLUMN "lane" TEXT NOT NULL DEFAULT 'submit';
ALTER TABLE "BackgroundJob" ADD COLUMN "network" "Network";

-- Existing jobs: deposit credit/verification work is the confirm lane.
UPDATE "BackgroundJob" SET "lane" = 'confirm'
WHERE "type" IN ('PROCESS_DEPOSIT', 'PROCESS_TOPUP', 'DEPOSIT_SCAN_TRANSFER');

-- Backfill the chain from the payload when it names a known network.
UPDATE "BackgroundJob" SET "network" = ("payload"->>'network')::"Network"
WHERE "payload"->>'network' IN ('SEPOLIA', 'ETHEREUM', 'BSC', 'SOLANA', 'SOLANA_DEVNET', 'BITCOIN', 'TRON', 'XRP', 'MONERO');

CREATE INDEX "BackgroundJob_lane_network_status_nextAttemptAt_idx"
ON "BackgroundJob"("lane", "network", "status", "nextAttemptAt");
