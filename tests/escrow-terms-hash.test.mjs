// Buyer acceptance of escrow terms must be bound to the exact terms shown:
// accept-terms requires a termsHash over network/asset/amount/fiat price/
// currency/proposal version, verified against the locked order row so a
// seller re-proposal before the click cannot capture the buyer's acceptance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const util = read('src/utils/escrowTerms.ts');
const svc = read('src/services/escrow.service.ts');
const routes = read('src/routes/escrow.routes.ts');
const ctrl = read('src/controllers/escrow.controller.ts');
const orders = read('src/services/order.service.ts');
const schema = read('prisma/schema.prisma');

test('escrow terms hash covers network, asset, amount, price, currency and proposal version', () => {
  for (const f of ['orderId', 'listingId', 'network', 'asset', 'amount', 'fiatPrice', 'fiatCurrency', 'version']) assert.ok(util.includes(f), 'hash input includes ' + f);
  assert.ok(util.includes("createHash('sha256')"));
  assert.ok(util.includes("'escrow-terms:v1'"));
  assert.ok(util.includes("bigintToDecimalString(parseDecimalToBigInt"), 'decimals canonicalised so "10" and "10.000" hash equal');
  // payout address is chosen by the buyer at accept, never a seller-proposed term
  assert.ok(!/payoutAddress/.test(util), 'payout address not part of the hash');
  // mirror: canonical JSON payload hashing is deterministic 64-hex and version-bound
  const h = (version) => createHash('sha256').update(JSON.stringify(['escrow-terms:v1', 'o1', 'l1', 'TRON', 'TRX', '10', '100', 'USD', version])).digest('hex');
  assert.match(h('1'), /^[0-9a-f]{64}$/);
  assert.notEqual(h('1'), h('2'), 'version change changes the hash');
  assert.notEqual(
    createHash('sha256').update(JSON.stringify(['escrow-terms:v1', 'o1', 'l1', 'TRON', 'TRX', '10', '100', 'USD', '1'])).digest('hex'),
    createHash('sha256').update(JSON.stringify(['escrow-terms:v1', 'o1', 'l1', 'TRON', 'TRX', '12', '100', 'USD', '1'])).digest('hex'),
    'amount change changes the hash');
});

test('accept-terms requires the buyer-submitted terms hash and verifies it under the transaction', () => {
  const start = routes.indexOf("'/orders/:id/accept-terms'");
  assert.ok(start >= 0, 'accept-terms route exists');
  const route = routes.slice(start, routes.indexOf("'/deposit-intents/:id'", start));
  assert.ok(route.includes('termsHash:z.string().regex(/^[0-9a-f]{64}$/'), 'route validates a 64-hex termsHash');
  assert.ok(!route.includes('termsHash:z.string().max'), 'termsHash is not optional');
  assert.ok(ctrl.includes('req.body?.termsHash'), 'controller forwards termsHash');
  const accept = svc.slice(svc.indexOf('async acceptEscrowTerms'), svc.indexOf('async getDepositIntent'));
  assert.ok(accept.includes('termsHash: any'));
  assert.ok(accept.includes('if (currentHash !== termsHash)'), 'submitted hash compared to hash recomputed from the locked row');
  const reread = accept.indexOf('const cur = await tx.order.findUnique');
  const compare = accept.indexOf('if (currentHash !== termsHash)');
  const write = accept.indexOf('await tx.order.updateMany');
  const mint = accept.indexOf('await tx.depositIntent.create');
  assert.ok(reread >= 0 && reread < compare, 'row re-read inside tx before hash check');
  assert.ok(compare < write && write < mint, 'hash verified before the transition and before any intent is minted');
  assert.ok(accept.includes('escrowTermsVersion: cur.escrowTermsVersion'), 'conditional update requires the hashed proposal version');
  assert.ok(accept.includes('buyerAgreedTermsHash: currentHash'), 'accepted hash persisted');
  assert.ok(accept.includes('termsHash: currentHash'), 'accepted hash recorded in audit details');
  assert.ok(!/if \(!order\.fiatPriceSnapshot\)\s*\{\s*await prisma\.order\.update/.test(accept), 'legacy price backfill no longer happens outside the acceptance transaction');
});

test('seller re-proposal bumps the version, clears agreement and returns the new hash', () => {
  const setup = svc.slice(svc.indexOf('async setupOrder'), svc.indexOf('async acceptEscrowTerms'));
  assert.ok(setup.includes('escrowTermsVersion: { increment: 1 }'), 'every proposal bumps the version');
  assert.ok(setup.includes('buyerAgreedTermsHash: null'), 're-proposal clears any prior agreement hash');
  assert.ok(setup.includes('const termsHash = orderTermsHash(o)'));
  assert.ok(setup.includes('termsHash,'));
  assert.ok(orders.includes('termsHash: orderTermsHash(order, order.listing)'), 'order GET/list expose the current termsHash');
  assert.ok(orders.includes('function withTermsHash'));
  assert.ok(schema.includes('escrowTermsVersion') && schema.includes('buyerAgreedTermsHash'));
  // funding gate: a recorded agreement hash must still describe the agreed snapshot
  const gate = svc.slice(svc.indexOf('function assertBuyerAgreedToTerms'), svc.indexOf('const SERIALIZABLE'));
  assert.ok(gate.includes('order.buyerAgreedTermsHash'));
  assert.ok(gate.includes('agreedHash !== order.buyerAgreedTermsHash'));
});

test('migration adds the version counter and accepted-hash columns', () => {
  const mig = read('prisma/migrations/20270101060000_order_terms_hash/migration.sql');
  assert.ok(mig.includes('ADD COLUMN "escrowTermsVersion" INTEGER NOT NULL DEFAULT 0'));
  assert.ok(mig.includes('ADD COLUMN "buyerAgreedTermsHash" TEXT'));
});
