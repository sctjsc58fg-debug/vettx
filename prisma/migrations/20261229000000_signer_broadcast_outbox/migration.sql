-- Durable signer idempotency outbox (correlationId -> tx hash).
-- Replaces the signer's in-memory Map, which forgot broadcasts on restart
-- and could double-pay. One row per correlationId, claimed before broadcast.

CREATE TYPE "SignerBroadcastStatus" AS ENUM ('CLAIMED', 'COMPLETED', 'FAILED');

CREATE TABLE "SignerBroadcast" (
    "correlationId" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "network" "Network" NOT NULL,
    "status" "SignerBroadcastStatus" NOT NULL DEFAULT 'CLAIMED',
    "txHash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "lastError" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SignerBroadcast_pkey" PRIMARY KEY ("correlationId")
);

CREATE INDEX "SignerBroadcast_status_expiresAt_idx" ON "SignerBroadcast"("status", "expiresAt");