SELECT "entryType", account, amount, "idempotencyKey" FROM "EscrowLedgerEntry" WHERE "orderId"='fixreorg000000000000001' ORDER BY "createdAt";
SELECT status, "failureReason" FROM "DepositIntent" WHERE id='fixintent00000000000001';
SELECT status, "reorgFlag" FROM "Order" WHERE id='fixreorg000000000000001';
SELECT "entryType", account, amount, "idempotencyKey", memo FROM "EscrowLedgerEntry" WHERE "idempotencyKey" LIKE 'withdrawal-reversal:%' ORDER BY "createdAt" DESC LIMIT 3;
SELECT correlationId, status, attempts FROM "SignerBroadcast" ORDER BY "createdAt" DESC LIMIT 6;
SELECT "entryType", account, amount, "idempotencyKey" FROM "EscrowLedgerEntry" WHERE "idempotencyKey" LIKE 'dispute-refund:%' ORDER BY "createdAt";