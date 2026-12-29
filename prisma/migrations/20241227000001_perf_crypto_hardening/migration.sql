-- Performance & crypto-marketplace hardening migration.
-- Safe to run on an existing DB: ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS.

-- Required for fast case-insensitive trigram text search (see listing.service).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Enums
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'KycStatus') THEN
    CREATE TYPE "KycStatus" AS ENUM ('NONE', 'PENDING', 'VERIFIED', 'REJECTED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AssetCode') THEN
    CREATE TYPE "AssetCode" AS ENUM ('BTC', 'ETH', 'USDT', 'USDC', 'SOL', 'BNB', 'XRP', 'ADA', 'OTHER');
  END IF;
END $$;

-- User.kycStatus
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "kycStatus" "KycStatus" NOT NULL DEFAULT 'NONE';

-- Listing crypto fields
ALTER TABLE "Listing" ADD COLUMN IF NOT EXISTS "asset" "AssetCode" NOT NULL DEFAULT 'OTHER';
ALTER TABLE "Listing" ADD COLUMN IF NOT EXISTS "minAmount" DECIMAL(36,18);
ALTER TABLE "Listing" ADD COLUMN IF NOT EXISTS "maxAmount" DECIMAL(36,18);

-- Composite indexes for hot queries
CREATE INDEX IF NOT EXISTS "User_isBanned_deletedAt_idx" ON "User"("isBanned", "deletedAt");
CREATE INDEX IF NOT EXISTS "User_createdAt_idx" ON "User"("createdAt");
CREATE INDEX IF NOT EXISTS "Category_deletedAt_idx" ON "Category"("deletedAt");
CREATE INDEX IF NOT EXISTS "Listing_status_createdAt_idx" ON "Listing"("status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Listing_status_price_idx" ON "Listing"("status", "price");
CREATE INDEX IF NOT EXISTS "Listing_asset_status_idx" ON "Listing"("asset", "status");
CREATE INDEX IF NOT EXISTS "Listing_sellerId_status_idx" ON "Listing"("sellerId", "status");
CREATE INDEX IF NOT EXISTS "WishlistItem_userId_createdAt_idx" ON "WishlistItem"("userId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Conversation_userAId_lastMessageAt_idx" ON "Conversation"("userAId", "lastMessageAt" DESC);
CREATE INDEX IF NOT EXISTS "Conversation_userBId_lastMessageAt_idx" ON "Conversation"("userBId", "lastMessageAt" DESC);
CREATE INDEX IF NOT EXISTS "Message_conversationId_createdAt_idx" ON "Message"("conversationId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Message_conversationId_isRead_idx" ON "Message"("conversationId", "isRead");
CREATE INDEX IF NOT EXISTS "Order_buyerId_status_createdAt_idx" ON "Order"("buyerId", "status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Order_sellerId_status_createdAt_idx" ON "Order"("sellerId", "status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Order_listingId_buyerId_status_idx" ON "Order"("listingId", "buyerId", "status");
CREATE INDEX IF NOT EXISTS "RefreshToken_userId_revokedAt_idx" ON "RefreshToken"("userId", "revokedAt");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_expiresAt_idx" ON "PasswordResetToken"("expiresAt");
CREATE INDEX IF NOT EXISTS "Report_status_createdAt_idx" ON "Report"("status", "createdAt" DESC);

-- Trigram GIN indexes make `contains ... insensitive` searches fast (no seq scan).
CREATE INDEX IF NOT EXISTS "Listing_title_trgm_idx" ON "Listing" USING gin ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Listing_description_trgm_idx" ON "Listing" USING gin ("description" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "User_email_trgm_idx" ON "User" USING gin ("email" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "User_displayName_trgm_idx" ON "User" USING gin ("displayName" gin_trgm_ops);
