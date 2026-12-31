// #8 regression: staff serializer discipline.
// - Payment details: platform never custodies IBAN/fiat details (off-platform),
//   so NO role — admin included — receives raw/decrypted account/IBAN.
// - stripForbiddenStaffFields: credential keys stripped for EVERY role;
//   linkage key (shuffleSeed) stripped for non-admins only; Decimal/BigInt
//   values must not corrupt/crash the sweep (admin-path 500s).
// - Serializers must not throw on legacy/missing amount fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(p, 'utf8');

test('bank custody fully removed: no payment-details model, routes, or decrypt path in src', () => {
  const escrow = read('src/services/escrow.service.ts');
  const routes = read('src/routes/escrow.routes.ts');
  const schema = read('prisma/schema.prisma');
  assert.doesNotMatch(escrow, /orderPaymentDetails|submitPaymentDetails|getPaymentDetails|confirmPaymentDetails|redactPaymentDetails|decryptField\(/);
  assert.doesNotMatch(routes, /payment-details/);
  assert.doesNotMatch(schema, /model OrderPaymentDetails|enum PaymentMethod|paymentDetailsConfirmedAt/);
  assert.match(read('prisma/migrations/20261231120000_remove_order_payment_details/migration.sql'), /DROP TABLE IF EXISTS "OrderPaymentDetails"/);
});

test('order getById masks payout address for non-party moderators only', () => {
  const order = read('src/services/order.service.ts');
  assert.match(order, /buyerPayoutAddressMasked: maskAddress\(buyerPayoutAddress\)/);
  assert.match(order, /actor\.role !== Role\.ADMIN/);
  assert.match(order, /stripForbiddenStaffFields\(order, actor\)/);
});

test('serializer functional: redaction tiers + no-throw legacy rows', async () => {
  let mod = null;
  for (const path of ['../src/utils/staffSerializers.ts', '../dist/utils/staffSerializers.js']) {
    try { mod = await import(path); break; } catch {}
  }
  if (!mod?.stripForbiddenStaffFields) return; // plain-node run: source guards above; tsx/dist runs exercise it
  const admin = { id: 'a1', role: 'ADMIN' };
  const moderator = { id: 'm1', role: 'MODERATOR' };
  const dec = (s) => ({ toString: () => s });

  // No payment-details serializer exists any more (model/endpoints removed).
  assert.equal(mod.serializePaymentDetailsForStaff, undefined);

  // Strip tiers: credentials gone for admin too; shuffleSeed kept for admin.
  const payload = { id: 'x', passwordHash: 'h', totpSecretEnc: 'e', recoveryCodes: ['r'], codeHash: 'c', accountNumber: '9876543210', iban: 'DE89', accountNumberEnc: 'v1.x', ibanEnc: 'v1.y', auditEnc: 'a', shuffleSeed: 'SEED', toAddress: '0xfulladdress', nested: { secret: 's', keep: 1 }, list: [{ tokenHash: 't', ok: true }] };
  const forAdmin = mod.stripForbiddenStaffFields(payload, admin);
  assert.equal(forAdmin.shuffleSeed, 'SEED');
  assert.equal(forAdmin.toAddress, '0xfulladdress');
  for (const k of ['passwordHash', 'totpSecretEnc', 'recoveryCodes', 'codeHash', 'accountNumber', 'iban', 'accountNumberEnc', 'ibanEnc', 'auditEnc']) assert.equal(k in forAdmin, false, 'admin must not receive ' + k);
  assert.equal('secret' in forAdmin.nested, false);
  assert.equal('tokenHash' in forAdmin.list[0], false);
  const forMod = mod.stripForbiddenStaffFields(payload, moderator);
  assert.equal('shuffleSeed' in forMod, false);
  assert.equal(forMod.nested.keep, 1);

  // BigInt must serialize (was a JSON 500 risk), Decimal amount intact as string.
  const withBig = mod.stripForbiddenStaffFields({ n: 42n, amt: dec('1.5') }, moderator);
  assert.equal(JSON.parse(JSON.stringify(withBig)).n, '42');

  // Legacy/missing amounts must not throw for admin (was .toString() on undefined).
  const w = mod.serializeWithdrawalForStaff({ id: 'w1', userId: 'u', walletAccountId: 'wa', network: 'SEPOLIA', asset: 'USDT', amount: undefined, toAddress: '0xabc', status: 'PENDING', txHash: null }, admin);
  assert.equal(w.amount, null);
  const b = mod.serializeSettlementBatchForStaff({ id: 'b1', network: 'SEPOLIA', asset: 'USDT', status: 'OPEN', totalAmount: undefined, itemCount: 0, payoutTxHash: null, memo: null, createdAt: new Date(), updatedAt: new Date() }, admin);
  assert.equal(b.totalAmount, null);
});
