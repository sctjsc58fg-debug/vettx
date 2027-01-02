-- Persist the Ed25519 approval proof on signer-issued authorizations so the
-- signer can re-verify the signature at consumption time instead of trusting
-- the approvalKeyId column.
ALTER TABLE "SignerAuthorization"
  ADD COLUMN "approvalSignature" TEXT,
  ADD COLUMN "approvalIssuedAt" INTEGER,
  ADD COLUMN "approvalExpiresAt" INTEGER,
  ADD COLUMN "approvalNonce" TEXT;
