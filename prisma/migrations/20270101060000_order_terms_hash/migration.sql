-- Bind buyer acceptance of escrow terms to the exact terms the seller
-- proposed. escrowTermsVersion is bumped on every seller proposal and feeds
-- the canonical terms hash (src/utils/escrowTerms.ts) that accept-terms must
-- echo back; buyerAgreedTermsHash stores the hash the buyer accepted.
ALTER TABLE "Order"
  ADD COLUMN "escrowTermsVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "buyerAgreedTermsHash" TEXT;
