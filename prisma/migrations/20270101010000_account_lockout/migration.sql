-- Per-account lockout for password login and TOTP verification (complements
-- the per-IP auth rate limit).
CREATE TABLE "AccountLockout" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "accountKey" TEXT NOT NULL,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "windowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMP(3),
    "lastFailedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AccountLockout_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AccountLockout_scope_accountKey_key" ON "AccountLockout"("scope", "accountKey");
CREATE INDEX "AccountLockout_lockedUntil_idx" ON "AccountLockout"("lockedUntil");
