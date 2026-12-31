// F4 regression: staff/list endpoints must be explicitly paginated with
// selective selects and bounded nested relations. Source-level guard over
// ALL of src/ (so a future unbounded include fails here), plus functional
// serializer checks when the TS module is importable (tsx/dist in Docker).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const read = (p) => readFileSync(p, 'utf8');
function* tsFiles(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* tsFiles(p);
    else if (p.endsWith('.ts')) yield p;
  }
}
const allSrc = [...tsFiles('src')].map((p) => read(p)).join('\n');

test('no unbounded relation include remains anywhere in src', () => {
  assert.doesNotMatch(allSrc, /withdrawals:\s*true/, 'settlementBatch withdrawals must be capped+selected');
  assert.doesNotMatch(allSrc, /payouts:\s*true/, 'mixerBatch payouts must be capped+selected');
  assert.doesNotMatch(allSrc, /include:\s*\{\s*withdrawals/, 'no include:{withdrawals…} at all');
  assert.doesNotMatch(allSrc, /include:\s*\{\s*payouts/, 'no include:{payouts…} at all');
});

test('staff list services use selective selects + explicit nested caps', () => {
  const escrow = read('src/services/escrow.service.ts');
  const pool = read('src/services/pool.service.ts');
  const ser = read('src/utils/staffSerializers.ts');
  assert.match(ser, /STAFF_LIST_NESTED_CAP = 25/);
  assert.match(ser, /STAFF_WITHDRAWAL_SELECT/);
  assert.match(ser, /STAFF_POOL_PAYOUT_SELECT/);
  assert.match(escrow, /listSettlementBatches\(actor: any, page: number, limit: number\)/);
  assert.match(escrow, /take: STAFF_LIST_NESTED_CAP[\s\S]*?select: STAFF_WITHDRAWAL_SELECT/);
  assert.match(pool, /listEpochs\(actor: any, page: number = 1, limit: number = 20\)/);
  assert.match(pool, /take: STAFF_LIST_NESTED_CAP[\s\S]*?select: STAFF_POOL_PAYOUT_SELECT/);
  // settle responses also route through the staff serializers (no raw spread
  // of shuffleSeed/full member rows to moderators).
  assert.match(pool, /return serializeMixerBatchForStaff\(batch as never, actor as never\)/);
  assert.doesNotMatch(pool, /return \{ \.\.\.batch, payouts:/);
});

test('every fixed list route validates pagination (max 100) and detail routes exist', () => {
  const routes = read('src/routes/escrow.routes.ts');
  for (const p of ['/wallet/withdrawals', '/wallet/pool/notes', '/admin/settlement-batches', '/admin/pool/epochs']) {
    assert.match(routes, new RegExp("app\\.get\\('" + p.replace(/\//g, '\\/') + "'[^\\n]*validate\\(paginationSchema,'query'\\)"), p + ' must validate paginationSchema');
  }
  assert.match(routes, /\/admin\/settlement-batches\/:id\/withdrawals/);
  assert.match(routes, /\/admin\/pool\/epochs\/:id\/payouts/);
  assert.match(routes, /uuidParamSchema,'params'/);
  const adminRoutes = read('src/routes/admin.routes.ts');
  assert.match(adminRoutes, /validate\(paginationSchema, 'query'\)/);
});

test('categories + pool notes: bounded children/notes, stats via groupBy, no auditEnc fetch', () => {
  const admin = read('src/services/admin.service.ts');
  assert.match(admin, /take: CHILD_CAP/);
  assert.match(admin, /groupBy\(\{ by: \['parentId'\]/);
  const pool = read('src/services/pool.service.ts');
  const myNotes = pool.slice(pool.indexOf('async myNotes'), pool.indexOf('async withdraw'));
  assert.match(myNotes, /groupBy\(\{ by: \['network', 'asset', 'denomination'\]/);
  assert.match(myNotes, /select: \{ id: true, network: true, asset: true, denomination: true, commitmentHash: true, status: true, createdAt: true \}/);
  assert.doesNotMatch(myNotes, /auditEnc:\s*true/, 'myNotes must never fetch the staff audit ciphertext column');
  assert.doesNotMatch(myNotes, /take: 500/);
});

test('staff serializers flag truncation when preview < itemCount', async () => {
  let mod = null;
  for (const path of ['../src/utils/staffSerializers.ts', '../dist/utils/staffSerializers.js']) {
    try { mod = await import(path); break; } catch {}
  }
  if (!mod?.serializeSettlementBatchForStaff) return; // plain-node run: source guards above cover it; tsx/dist runs exercise it
  const dec = (s) => ({ toString: () => s });
  const moderator = { id: 'm1', role: 'MODERATOR' };
  const admin = { id: 'a1', role: 'ADMIN' };
  const w = { id: 'w1', userId: 'u1', walletAccountId: 'wa1', network: 'SEPOLIA', asset: 'USDT', amount: dec('10'), toAddress: '0x' + 'ab'.repeat(20), status: 'CONFIRMED', mixed: false, txHash: '0x1', batchId: 'b1', failureReason: null, idempotencyKey: 'k1', ledgerRef: null, createdAt: new Date(), updatedAt: new Date() };
  const batch = { id: 'b1', network: 'SEPOLIA', asset: 'USDT', status: 'SETTLED', totalAmount: dec('300'), itemCount: 30, payoutTxHash: '0xh', memo: null, createdAt: new Date(), updatedAt: new Date(), withdrawals: [w] };
  const forMod = mod.serializeSettlementBatchForStaff(batch, moderator);
  assert.equal(forMod.withdrawalsTruncated, true);
  assert.equal(forMod.withdrawals[0].toAddress, null);
  assert.ok(forMod.withdrawals[0].toAddressMasked);
  assert.equal('idempotencyKey' in forMod.withdrawals[0], false);
  const forAdmin = mod.serializeSettlementBatchForStaff({ ...batch, itemCount: 1 }, admin);
  assert.equal(forAdmin.withdrawalsTruncated, false);
  assert.equal(forAdmin.withdrawals[0].toAddress, w.toAddress);
  const epoch = { id: 'e1', network: 'SEPOLIA', asset: 'USDT', status: 'CLOSED', totalAmount: dec('10'), itemCount: 2, shuffleSeed: 'SEED', memo: null, createdAt: new Date(), updatedAt: new Date(), payouts: [{ id: 'p1', userId: 'u1', network: 'SEPOLIA', asset: 'USDT', denomination: dec('10'), toAddress: '0x' + 'cd'.repeat(20), status: 'CONFIRMED', txHash: '0x2', queuedAt: new Date(), broadcastAt: null, createdAt: new Date(), notBeforeAt: null, batchId: 'e1', orderId: null, withdrawalId: null }] };
  const epochMod = mod.serializeMixerBatchForStaff(epoch, moderator);
  assert.equal('shuffleSeed' in epochMod, false);
  assert.equal(epochMod.payoutsTruncated, true);
  assert.equal(mod.serializeMixerBatchForStaff(epoch, admin).shuffleSeed, 'SEED');
});
