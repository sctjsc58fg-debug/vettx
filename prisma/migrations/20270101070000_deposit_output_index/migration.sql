-- AlterTable
ALTER TABLE "DepositIntent" ADD COLUMN "outputIndex" INTEGER;

-- DropIndex
DROP INDEX IF EXISTS "DepositIntent_network_txHash_key";

-- Backfill existing tx-bound intents to output 0 (safe under the old unique(network, txHash),
-- which allowed at most one row per (network, txHash)).
UPDATE "DepositIntent" SET "outputIndex" = 0 WHERE "txHash" IS NOT NULL AND "outputIndex" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "DepositIntent_network_txHash_outputIndex_key" ON "DepositIntent"("network", "txHash", "outputIndex");

-- CreateIndex
CREATE INDEX "DepositIntent_network_txHash_idx" ON "DepositIntent"("network", "txHash");
