-- Remove all bank/IBAN payment-details custody. The platform never collects
-- fiat payment details: fiat is exchanged off-platform between the parties,
-- and on-platform escrow only locks crypto until the seller confirms receipt.
-- Dropping the table also deletes any legacy stored bank-detail ciphertext.
DROP TABLE IF EXISTS "OrderPaymentDetails";
DROP TYPE IF EXISTS "PaymentMethod";
ALTER TABLE "Order" DROP COLUMN IF EXISTS "paymentDetailsConfirmedAt";
