-- Custodial fixed-denomination pool: notes, payouts, epoch batches.
CREATE TYPE "DepositIntentKind" AS ENUM ('TOPUP', 'ORDER', 'POOL');
CREATE TYPE "PoolNoteStatus" AS ENUM ('UNSPENT', 'SPENT');
CREATE TYPE "PoolPayoutStatus" AS ENUM ('QUEUED', 'BROADCAST', 'CONFIRMED', 'FAILED');

ALTER TABLE "DepositIntent" ADD COLUMN "kind" "DepositIntentKind" NOT NULL DEFAULT 'TOPUP';
CREATE INDEX "DepositIntent_kind_status_idx" ON "DepositIntent"("kind", "status");

CREATE TABLE "PoolBucket" (
  "id" TEXT NOT NULL,
  "account" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PoolBucket_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PoolBucket_account_key" ON "PoolBucket"("account");

CREATE TABLE "MixerBatch" (
  "id" TEXT NOT NULL,
  "network" "Network" NOT NULL,
  "asset" "AssetCode" NOT NULL,
  "status" "BatchStatus" NOT NULL DEFAULT 'OPEN',
  "totalAmount" DECIMAL(36,18) NOT NULL DEFAULT 0,
  "itemCount" INTEGER NOT NULL DEFAULT 0,
  "shuffleSeed" TEXT NOT NULL,
  "memo" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MixerBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MixerBatch_network_asset_status_idx" ON "MixerBatch"("network", "asset", "status");

CREATE TABLE "PoolPayout" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "network" "Network" NOT NULL,
  "asset" "AssetCode" NOT NULL,
  "denomination" DECIMAL(36,18) NOT NULL,
  "toAddress" TEXT NOT NULL,
  "status" "PoolPayoutStatus" NOT NULL DEFAULT 'QUEUED',
  "requestKey" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "txHash" TEXT,
  "batchId" TEXT,
  "orderId" TEXT,
  "failureReason" TEXT,
  "queuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "broadcastAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PoolPayout_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PoolPayout_idempotencyKey_key" ON "PoolPayout"("idempotencyKey");
CREATE INDEX "PoolPayout_userId_status_createdAt_idx" ON "PoolPayout"("userId", "status", "createdAt" DESC);
CREATE INDEX "PoolPayout_network_asset_status_idx" ON "PoolPayout"("network", "asset", "status");
CREATE INDEX "PoolPayout_requestKey_idx" ON "PoolPayout"("requestKey");
CREATE INDEX "PoolPayout_batchId_idx" ON "PoolPayout"("batchId");
CREATE INDEX "PoolPayout_orderId_idx" ON "PoolPayout"("orderId");

CREATE TABLE "PoolNote" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "network" "Network" NOT NULL,
  "asset" "AssetCode" NOT NULL,
  "denomination" DECIMAL(36,18) NOT NULL,
  "commitmentHash" TEXT NOT NULL,
  "status" "PoolNoteStatus" NOT NULL DEFAULT 'UNSPENT',
  "depositIntentId" TEXT,
  "payoutId" TEXT,
  "auditEnc" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "spentAt" TIMESTAMP(3),
  CONSTRAINT "PoolNote_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PoolNote_commitmentHash_key" ON "PoolNote"("commitmentHash");
CREATE UNIQUE INDEX "PoolNote_depositIntentId_key" ON "PoolNote"("depositIntentId");
CREATE UNIQUE INDEX "PoolNote_payoutId_key" ON "PoolNote"("payoutId");
CREATE INDEX "PoolNote_userId_status_network_asset_idx" ON "PoolNote"("userId", "status", "network", "asset");
CREATE INDEX "PoolNote_network_asset_denomination_status_idx" ON "PoolNote"("network", "asset", "denomination", "status");

ALTER TABLE "PoolPayout" ADD CONSTRAINT "PoolPayout_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PoolPayout" ADD CONSTRAINT "PoolPayout_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "MixerBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PoolNote" ADD CONSTRAINT "PoolNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PoolNote" ADD CONSTRAINT "PoolNote_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "PoolPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;
