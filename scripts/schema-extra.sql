-- Extra DDL that Prisma schema cannot express (applied by the entrypoint
-- after prisma db push on every start; idempotent).
-- CONFIRMING-deposit re-drive sweep (reconcileStuck + watcher tick):
-- scans status=CONFIRMING ordered by updatedAt, so index the predicate.
CREATE INDEX IF NOT EXISTS "DepositIntent_status_updatedAt_idx"
  ON "DepositIntent"("status", "updatedAt")
  WHERE "status" = 'CONFIRMING';

CREATE UNIQUE INDEX IF NOT EXISTS "BackgroundJob_dedupeKey_active_key"
  ON "BackgroundJob"("dedupeKey")
  WHERE "dedupeKey" IS NOT NULL AND "status" IN ('PENDING','PROCESSING');

-- Backfill DepositIntent.denomination for POOL intents created before the
-- column existed. Only UNAMBIGUOUS rows are filled: expectedAmount is the
-- tagged amount (denomination + <1-unit offset), so the denomination is the
-- listed pool denomination in [expectedAmount-1, expectedAmount] ONLY when
-- exactly one listed denomination fits that window. BTC/ETH/SOL/BNB/XMR
-- legacy tagged intents whose window contains several tiers stay NULL and
-- fail closed at credit time (resolvePoolDenomination legacy path) rather
-- than being guessed. New intents always store denomination at creation.
UPDATE "DepositIntent" d SET "denomination" = sub.denom
FROM (
  SELECT d2.id AS intent_id, t.denom::numeric AS denom
  FROM "DepositIntent" d2
  JOIN (VALUES
    ('BITCOIN','BTC',0.001::numeric),('BITCOIN','BTC',0.01),('BITCOIN','BTC',0.1),
    ('ETHEREUM','ETH',0.01),('ETHEREUM','ETH',0.1),('ETHEREUM','ETH',1),
    ('SEPOLIA','ETH',0.01),('SEPOLIA','ETH',0.1),('SEPOLIA','ETH',1),
    ('TRON','TRX',10),('TRON','TRX',100),('TRON','TRX',1000),
    ('SOLANA','SOL',0.1),('SOLANA','SOL',1),('SOLANA','SOL',10),
    ('SOLANA_DEVNET','SOL',0.1),('SOLANA_DEVNET','SOL',1),('SOLANA_DEVNET','SOL',10),
    ('BSC','BNB',0.01),('BSC','BNB',0.1),('BSC','BNB',1),
    ('XRP','XRP',10),('XRP','XRP',100),('XRP','XRP',1000),
    ('MONERO','XMR',0.1),('MONERO','XMR',1),('MONERO','XMR',10)
  ) AS t(net, ast, denom)
    ON t.net = d2.network::text AND t.ast = d2.asset::text
   AND d2."expectedAmount" >= t.denom AND d2."expectedAmount" - t.denom < 1
  WHERE d2.kind = 'POOL' AND d2.denomination IS NULL AND d2."expectedAmount" IS NOT NULL
    AND (SELECT COUNT(*) FROM (VALUES
      ('BITCOIN','BTC',0.001::numeric),('BITCOIN','BTC',0.01),('BITCOIN','BTC',0.1),
      ('ETHEREUM','ETH',0.01),('ETHEREUM','ETH',0.1),('ETHEREUM','ETH',1),
      ('SEPOLIA','ETH',0.01),('SEPOLIA','ETH',0.1),('SEPOLIA','ETH',1),
      ('TRON','TRX',10),('TRON','TRX',100),('TRON','TRX',1000),
      ('SOLANA','SOL',0.1),('SOLANA','SOL',1),('SOLANA','SOL',10),
      ('SOLANA_DEVNET','SOL',0.1),('SOLANA_DEVNET','SOL',1),('SOLANA_DEVNET','SOL',10),
      ('BSC','BNB',0.01),('BSC','BNB',0.1),('BSC','BNB',1),
      ('XRP','XRP',10),('XRP','XRP',100),('XRP','XRP',1000),
      ('MONERO','XMR',0.1),('MONERO','XMR',1),('MONERO','XMR',10)
    ) AS t2(net, ast, denom)
    WHERE t2.net = d2.network::text AND t2.ast = d2.asset::text
      AND d2."expectedAmount" >= t2.denom AND d2."expectedAmount" - t2.denom < 1) = 1
) sub
WHERE d.id = sub.intent_id AND d.denomination IS NULL;

-- System pool owner: User row backing POOL_OWNER_ID ('__pool__').
-- DepositAddress.userId is a FK to User, so the shared pool hot-wallet
-- address row cannot be created before this parent exists. Idempotent
-- upsert; never grants login (random unusable password hash, banned role
-- is not used - the account simply has no known credential).
INSERT INTO "User" (id, email, "passwordHash", "displayName", role, "createdAt", "updatedAt")
VALUES ('__pool__', '__pool__@system.invalid', '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '__pool__', 'USER', now(), now())
ON CONFLICT (id) DO NOTHING;

