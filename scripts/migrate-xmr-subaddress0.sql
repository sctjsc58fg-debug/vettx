-- XMR subaddress-0 theft remediation
-- Run against PostgreSQL AFTER deploying the fixed code, BEFORE enabling pool deposits on MONERO.
--
-- Problem: user deposit addresses could be allocated derivationIndex = 0, and the pool
-- upsert reassigned that row to userId = '__pool__', stealing subsequent deposits.
-- Fix in code: pool owns index 0 only; users start at index >= 1; bind refuses reassignment.
--
-- This script:
-- 1) Lists MONERO addresses still held by real users at derivationIndex 0 (stolen or at risk).
-- 2) Deactivates those user-owned index-0 rows so getOrCreateDepositAddress issues a new
--    subaddress (index >= 1) on next deposit request.
-- 3) Does NOT move on-chain funds. Any XMR already sent to a stolen/shared subaddress 0
--    must be reconciled manually (ledger + wallet RPC get_transfers).

BEGIN;

-- Diagnostic: user-owned MONERO index 0 (should be empty after remediation)
SELECT id, "userId", address, "derivationIndex", "isActive", "createdAt"
FROM "DepositAddress"
WHERE network = 'MONERO'
  AND "derivationIndex" = 0
  AND "userId" <> '__pool__';

-- Deactivate user-owned index-0 rows so they are no longer returned as active deposit addresses
UPDATE "DepositAddress"
SET "isActive" = false,
    "updatedAt" = NOW()
WHERE network = 'MONERO'
  AND "derivationIndex" = 0
  AND "userId" <> '__pool__'
  AND "isActive" = true;

-- Ensure any pool-owned MONERO row is active at index 0 (created by app on next pool intent)
UPDATE "DepositAddress"
SET "isActive" = true,
    "derivationIndex" = 0,
    "updatedAt" = NOW()
WHERE network = 'MONERO'
  AND "userId" = '__pool__';

COMMIT;

-- After running: have affected users request a fresh deposit address via the API
-- (getOrCreateDepositAddress will allocate index >= 1).
