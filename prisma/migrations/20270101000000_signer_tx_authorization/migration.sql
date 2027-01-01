-- Signer-side transaction authorization + daily spend limits.
CREATE TYPE "SignerAuthorizationStatus" AS ENUM ('AUTHORIZED', 'CONSUMED', 'EXPIRED', 'REJECTED');

CREATE TABLE "SignerAuthorization" (
    "id" TEXT NOT NULL,
    "correlationId" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "network" "Network" NOT NULL,
    "asset" "AssetCode" NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "toAddress" TEXT NOT NULL,
    "fromIndex" INTEGER NOT NULL DEFAULT 0,
    "approvalKeyId" TEXT,
    "status" "SignerAuthorizationStatus" NOT NULL DEFAULT 'AUTHORIZED',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SignerAuthorization_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SignerAuthorization_status_expiresAt_idx" ON "SignerAuthorization"("status", "expiresAt");
CREATE INDEX "SignerAuthorization_correlationId_idx" ON "SignerAuthorization"("correlationId");

CREATE TABLE "SignerDailySpend" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "asset" "AssetCode" NOT NULL,
    "day" TEXT NOT NULL,
    "userId" TEXT,
    "spent" DECIMAL(36,18) NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SignerDailySpend_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SignerDailySpend_scope_key" ON "SignerDailySpend"("scope");
CREATE INDEX "SignerDailySpend_asset_day_idx" ON "SignerDailySpend"("asset", "day");
