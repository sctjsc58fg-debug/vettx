-- Phase-2 seed: reorg order (M5), withdrawal user (M6), fund order (M7).
-- Valid cuid-format category id for listing validation.
INSERT INTO "Category" (id, name, slug, "createdAt", "updatedAt")
VALUES ('clfix000000000000000001', 'Fix Tests 2', 'fix-tests-2', now(), now())
ON CONFLICT (slug) DO NOTHING;

-- M5: order in CRYPTO_LOCKED with DEPOSIT_CREDIT + ESCROW_LOCK pair (10)
INSERT INTO "Order" (id, "listingId", "buyerId", "sellerId", status, "escrowNetwork", "escrowAsset", "expectedCryptoAmount", "lockedAmount", "lockedTxHash", "createdAt", "updatedAt", version)
SELECT 'fixreorg000000000000001', l.id, b.id, s.id, 'CRYPTO_LOCKED', 'SEPOLIA', 'ETH', 10, 10, 'fixreorgtx001', now(), now(), 1
FROM "Listing" l, "User" s, "User" b
WHERE s.email='fixseller@test.local' AND b.email='fixbuyer@test.local' AND l.id LIKE 'fixlst%'
LIMIT 1
ON CONFLICT (id) DO NOTHING;

INSERT INTO "DepositIntent" (id, "orderId", "userId", network, asset, "expectedAmount", "receivedAmount", status, "txHash", confirmations, "requiredConfirmations", "createdAt", "updatedAt")
SELECT 'fixintent00000000000001', 'fixreorg000000000000001', "sellerId", 'SEPOLIA', 'ETH', 10, 10, 'CREDITED', 'fixreorgtx001', 12, 3, now(), now()
FROM "Order" WHERE id='fixreorg000000000000001'
ON CONFLICT (id) DO NOTHING;

INSERT INTO "EscrowLedgerEntry" (id, "orderId", "userId", "entryType", account, "counterAccount", amount, asset, network, "txRef", "idempotencyKey", memo, "createdAt")
SELECT 'fixreorgled000000000001', 'fixreorg000000000000001', "sellerId", 'DEPOSIT_CREDIT', 'user:'||"sellerId"||':available', 'deposit:fixreorgtx001', 10, 'ETH', 'SEPOLIA', 'fixreorgtx001', 'deposit:SEPOLIA:fixreorgtx001', 'seed reorg credit', now()
FROM "Order" WHERE id='fixreorg000000000000001'
ON CONFLICT ("idempotencyKey") DO NOTHING;

INSERT INTO "EscrowLedgerEntry" (id, "orderId", "userId", "entryType", account, "counterAccount", amount, asset, network, "txRef", "idempotencyKey", memo, "createdAt")
SELECT 'fixreorgled000000000002', 'fixreorg000000000000001', "sellerId", 'ESCROW_LOCK', 'escrow:fixreorg000000000000001', 'user:'||"sellerId"||':available', 10, 'ETH', 'SEPOLIA', 'fixreorgtx001', 'lock:fixreorg000000000000001:fixreorgtx001', 'seed reorg lock', now()
FROM "Order" WHERE id='fixreorg000000000000001'
ON CONFLICT ("idempotencyKey") DO NOTHING;

-- M6: withdrawal user with balance 5 (registered by runner via API)
INSERT INTO "WalletAccount" (id, "userId", status, version, "dailyWithdrawn", "dailyLimit", "txLimit", "createdAt", "updatedAt")
SELECT 'fixwa-wuser-0000000001', id, 'ACTIVE', 0, 0, 10000, 1000, now(), now()
FROM "User" WHERE email='fixwuser@test.local'
ON CONFLICT ("userId") DO NOTHING;

INSERT INTO "EscrowLedgerEntry" (id, "orderId", "userId", "entryType", account, "counterAccount", amount, asset, network, "txRef", "idempotencyKey", memo, "createdAt")
SELECT 'fixwled0000000000000001', NULL, id, 'DEPOSIT_CREDIT', 'user:'||id||':available', 'deposit:fixwtx001', 5, 'ETH', 'SEPOLIA', 'fixwtx001', 'deposit:SEPOLIA:fixwtx001', 'seed withdrawal-user balance', now()
FROM "User" WHERE email='fixwuser@test.local'
ON CONFLICT ("idempotencyKey") DO NOTHING;

-- M7: AWAITING_DEPOSIT order needing 999999 ETH (seller has ~100)
INSERT INTO "Order" (id, "listingId", "buyerId", "sellerId", status, "escrowNetwork", "escrowAsset", "expectedCryptoAmount", "createdAt", "updatedAt", version)
SELECT 'fixfund000000000000001', l.id, b.id, s.id, 'AWAITING_DEPOSIT', 'SEPOLIA', 'ETH', 999999, now(), now(), 1
FROM "Listing" l, "User" s, "User" b
WHERE s.email='fixseller@test.local' AND b.email='fixbuyer@test.local' AND l.id LIKE 'fixlst%'
LIMIT 1
ON CONFLICT (id) DO NOTHING;

SELECT 'reorg order:' AS info, id, status FROM "Order" WHERE id='fixreorg000000000000001';
SELECT 'fund order:' AS info, id, status, "expectedCryptoAmount" FROM "Order" WHERE id='fixfund000000000000001';
SELECT 'category:' AS info, id, slug FROM "Category" WHERE slug='fix-tests-2';