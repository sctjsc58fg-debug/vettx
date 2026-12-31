// Live Docker regression for F4 (unbounded / weakly bounded list endpoints):
// settlement batches, pool epochs, categories, my withdrawals, pool notes.
// Seeds >cap member rows directly in the DB, then asserts over HTTP:
// explicit pagination (page/limit, meta), nested caps + truncation flags,
// selective fields (no auditEnc / mixingPoolNoteIds), staff redaction
// (moderator: masked addresses, no shuffleSeed/idempotencyKey; admin: full),
// validator rejections (limit=101/0), and auth gates (401/403).
// Run inside Docker against the dev (tsx) service:
//   docker compose --profile dev run --rm dev node tests/docker-adminpagination-inner.mjs
// (API_BASE defaults to http://api:3000; set to http://localhost:3000 when the
// dev service publishes 3000 on the host.)
import { PrismaClient } from '@prisma/client';

const BASE = process.env.API_BASE || 'http://localhost:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 500))); if (!c) FAILED = 1; };

async function req(m, p, b, t) {
  const h = { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
  const r = await fetch(BASE + p, { method: m, headers: h, body: b !== undefined ? JSON.stringify(b) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}
async function waitHealth() {
  for (let i = 0; i < 30; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) return; } catch {} await new Promise((s) => setTimeout(s, 2000)); }
  throw new Error('api never healthy at ' + BASE);
}
async function makeUser(suf, emailTag, role) {
  const email = `pg${suf}-${emailTag}@example.com`;
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  let r = await req('POST', '/api/auth/register', { email, password: pw });
  const id = r.json?.data?.user?.id;
  if (!id) throw new Error('register failed ' + emailTag + ': ' + r.text);
  await prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date(), ...(role ? { role } : {}) } });
  r = await req('POST', '/api/auth/login', { email, password: pw });
  const token = r.json?.data?.accessToken;
  if (!token) throw new Error('login failed ' + emailTag + ': ' + r.text);
  return { id, token };
}

const suf = String(Date.now());
let admin, mod, plain, wallet, batch, epoch, parentCat;
try {
  await waitHealth();
  admin = await makeUser(suf, 'admin', 'ADMIN');
  mod = await makeUser(suf, 'mod', 'MODERATOR');
  plain = await makeUser(suf, 'plain', null);
  check('staff fixtures logged in', !!(admin.token && mod.token && plain.token));

  wallet = await prisma.walletAccount.create({ data: { userId: plain.id } });

  // ---- fixtures: settlement batch with 30 withdrawals (list cap is 25) ----
  batch = await prisma.settlementBatch.create({ data: { network: 'SEPOLIA', asset: 'USDT', status: 'SETTLED', totalAmount: '300', itemCount: 30, payoutTxHash: '0xbatchhash', memo: 'pgtest' } });
  await prisma.withdrawal.createMany({ data: Array.from({ length: 30 }, (_, i) => ({
    userId: plain.id, walletAccountId: wallet.id, network: 'SEPOLIA', asset: 'USDT', amount: '10',
    toAddress: '0x' + 'ab'.repeat(20), status: 'CONFIRMED', batchId: batch.id, txHash: '0xw' + i,
    idempotencyKey: `pg-wd-${suf}-${i}`, mixingPoolNoteIds: ['note-secret-' + i],
  })) });

  // ---- fixtures: mixer epoch with 30 payouts (list cap is 25) ----
  epoch = await prisma.mixerBatch.create({ data: { network: 'SEPOLIA', asset: 'USDT', status: 'CLOSED', totalAmount: '300', itemCount: 30, shuffleSeed: 'SEEDSECRET-' + suf } });
  await prisma.poolPayout.createMany({ data: Array.from({ length: 30 }, (_, i) => ({
    userId: plain.id, network: 'SEPOLIA', asset: 'USDT', denomination: '10',
    toAddress: '0x' + 'cd'.repeat(20), status: 'CONFIRMED', requestKey: `pg-req-${suf}-${i}`,
    idempotencyKey: `pg-pay-${suf}-${i}`, batchId: epoch.id,
  })) });

  // ---- fixtures: category parent (sorts first) with 105 children (cap 100) ----
  parentCat = await prisma.category.create({ data: { name: 'AAA-pgtest-' + suf, slug: 'aaa-pgtest-' + suf } });
  await prisma.category.createMany({ data: Array.from({ length: 105 }, (_, i) => ({ name: `child-${suf}-${String(i).padStart(3, '0')}`, slug: `child-${suf}-${i}`, parentId: parentCat.id })) });

  // ---- fixtures: 25 UNSPENT pool notes (page cap exercised below) ----
  await prisma.poolNote.createMany({ data: Array.from({ length: 25 }, (_, i) => ({
    userId: plain.id, network: 'SEPOLIA', asset: 'USDT', denomination: '10',
    commitmentHash: `pgcommit-${suf}-${i}`, status: 'UNSPENT', auditEnc: 'AUDITSECRET-' + suf,
  })) });

  // ============ settlement batches ============
  let r = await req('GET', '/api/escrow/admin/settlement-batches?page=1&limit=100', undefined, mod.token);
  const myBatch = (r.json?.data || []).find((b) => b.id === batch.id);
  check('batches list paginated', r.status === 200 && Array.isArray(r.json?.data) && r.json.meta?.total >= 1, r.text);
  check('batch nested withdrawals capped at 25 + truncated flag', !!myBatch && myBatch.withdrawals.length === 25 && myBatch.withdrawalsTruncated === true && myBatch.itemCount === 30, JSON.stringify(myBatch?.withdrawals?.length) + '/' + myBatch?.withdrawalsTruncated);
  check('moderator batch: masked address, no idempotencyKey/toAddress', !!myBatch && myBatch.withdrawals[0].toAddress === null && !!myBatch.withdrawals[0].toAddressMasked && !('idempotencyKey' in myBatch.withdrawals[0]) && !('mixingPoolNoteIds' in myBatch.withdrawals[0]), JSON.stringify(myBatch?.withdrawals?.[0]));

  r = await req('GET', '/api/escrow/admin/settlement-batches?page=1&limit=100', undefined, admin.token);
  const myBatchAdmin = (r.json?.data || []).find((b) => b.id === batch.id);
  check('admin batch: full toAddress visible', !!myBatchAdmin && myBatchAdmin.withdrawals[0].toAddress === '0x' + 'ab'.repeat(20), JSON.stringify(myBatchAdmin?.withdrawals?.[0]));

  r = await req('GET', `/api/escrow/admin/settlement-batches/${batch.id}/withdrawals?page=2&limit=10`, undefined, mod.token);
  check('batch withdrawals detail page2 = 10, meta.total=30', r.status === 200 && r.json.data.length === 10 && r.json.meta.total === 30, r.text);
  const page2Ids = (r.json.data || []).map((w) => w.id);
  r = await req('GET', `/api/escrow/admin/settlement-batches/${batch.id}/withdrawals?page=3&limit=10`, undefined, mod.token);
  check('batch withdrawals detail page3 disjoint', r.status === 200 && r.json.data.length === 10 && !(r.json.data || []).some((w) => page2Ids.includes(w.id)), r.text);
  r = await req('GET', '/api/escrow/admin/settlement-batches/00000000-0000-4000-8000-000000000000/withdrawals', undefined, mod.token);
  check('unknown batch -> 404', r.status === 404, r.text);
  r = await req('GET', '/api/escrow/admin/settlement-batches?limit=101', undefined, mod.token);
  check('batches limit=101 -> 400', r.status === 400, r.text);
  r = await req('GET', '/api/escrow/admin/settlement-batches', undefined, plain.token);
  check('batches non-staff -> 403', r.status === 403, r.text);
  r = await req('GET', '/api/escrow/admin/settlement-batches');
  check('batches anonymous -> 401', r.status === 401, r.text);

  // ============ pool epochs ============
  r = await req('GET', '/api/escrow/admin/pool/epochs?page=1&limit=100', undefined, mod.token);
  const myEpoch = (r.json?.data || []).find((b) => b.id === epoch.id);
  check('epochs list paginated + nested capped/truncated', r.status === 200 && !!myEpoch && myEpoch.payouts.length === 25 && myEpoch.payoutsTruncated === true && myEpoch.itemCount === 30, r.text.slice(0, 300));
  check('moderator epoch: NO shuffleSeed, masked toAddress', !!myEpoch && !('shuffleSeed' in myEpoch) && myEpoch.payouts[0].toAddress === null && !!myEpoch.payouts[0].toAddressMasked, JSON.stringify(myEpoch?.payouts?.[0]) + ' seedKey=' + ('shuffleSeed' in (myEpoch || {})));
  r = await req('GET', '/api/escrow/admin/pool/epochs?page=1&limit=100', undefined, admin.token);
  const myEpochAdmin = (r.json?.data || []).find((b) => b.id === epoch.id);
  check('admin epoch: shuffleSeed visible, full toAddress', !!myEpochAdmin && myEpochAdmin.shuffleSeed === 'SEEDSECRET-' + suf && myEpochAdmin.payouts[0].toAddress === '0x' + 'cd'.repeat(20), JSON.stringify(Object.keys(myEpochAdmin || {})));
  r = await req('GET', `/api/escrow/admin/pool/epochs/${epoch.id}/payouts?page=3&limit=10`, undefined, mod.token);
  check('epoch payouts detail page3 = 10, meta.total=30', r.status === 200 && r.json.data.length === 10 && r.json.meta.total === 30, r.text);
  r = await req('GET', '/api/escrow/admin/pool/epochs/00000000-0000-4000-8000-000000000000/payouts', undefined, mod.token);
  check('unknown epoch -> 404', r.status === 404, r.text);
  r = await req('GET', '/api/escrow/admin/pool/epochs?limit=0', undefined, mod.token);
  check('epochs limit=0 -> 400', r.status === 400, r.text);
  r = await req('GET', '/api/escrow/admin/pool/epochs', undefined, plain.token);
  check('epochs non-staff -> 403', r.status === 403, r.text);

  // ============ categories (public) ============
  r = await req('GET', '/api/admin/categories?page=1&limit=2');
  check('categories paginated', r.status === 200 && r.json.data.length === 2 && r.json.meta.total >= 2, r.text.slice(0, 200));
  r = await req('GET', '/api/admin/categories?page=1&limit=100');
  const myParent = (r.json?.data || []).find((c) => c.id === parentCat.id);
  // parent has 105 children; page-1 (name asc) may not include it if other AAA cats exist — check via its own presence when in page
  if (myParent) {
    check('category children capped at 100 + truncated', myParent.children.length === 100 && myParent.childrenTruncated === true, String(myParent.children.length) + '/' + myParent.childrenTruncated);
  } else {
    check('category parent within first page (name sorts first)', false, 'parent not in page1 limit100');
  }
  r = await req('GET', '/api/admin/categories?limit=101');
  check('categories limit=101 -> 400', r.status === 400, r.text);

  // ============ my withdrawals ============
  r = await req('GET', '/api/escrow/wallet/withdrawals?page=1&limit=10', undefined, plain.token);
  check('my withdrawals paginated', r.status === 200 && r.json.data.length === 10 && r.json.meta.total >= 30, r.text.slice(0, 200));
  check('my withdrawals: no internal mixing arrays', !(r.json?.data || []).some((w) => 'mixingPoolNoteIds' in w || 'mixingPoolPayoutIds' in w), JSON.stringify(r.json?.data?.[0] && Object.keys(r.json.data[0])));
  r = await req('GET', '/api/escrow/wallet/withdrawals?page=1&limit=10');
  check('my withdrawals anonymous -> 401', r.status === 401, r.text);

  // ============ pool notes ============
  r = await req('GET', '/api/escrow/wallet/pool/notes?page=1&limit=10', undefined, plain.token);
  const notes1 = r.json?.data?.notes || [];
  check('pool notes paginated', r.status === 200 && notes1.length === 10 && r.json.data.meta.total >= 25, r.text.slice(0, 250));
  check('pool notes: no auditEnc returned', !notes1.some((n) => 'auditEnc' in n), JSON.stringify(notes1[0] && Object.keys(notes1[0])));
  check('pool stats still present for the combo', (r.json?.data?.poolStats || []).some((s) => s.network === 'SEPOLIA' && s.asset === 'USDT'), JSON.stringify(r.json?.data?.poolStats));
  r = await req('GET', '/api/escrow/wallet/pool/notes?page=2&limit=10', undefined, plain.token);
  const notes2 = r.json?.data?.notes || [];
  check('pool notes page2 disjoint', notes2.length === 10 && !notes2.some((n) => notes1.some((m) => m.id === n.id)), r.text.slice(0, 200));
  r = await req('GET', '/api/escrow/wallet/pool/notes?limit=101', undefined, plain.token);
  check('pool notes limit=101 -> 400', r.status === 400, r.text);
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  // cleanup fixtures (children before parents; member rows before batches)
  try {
    if (parentCat) { await prisma.category.deleteMany({ where: { parentId: parentCat.id } }); await prisma.category.delete({ where: { id: parentCat.id } }).catch(() => {}); }
    if (epoch) { await prisma.poolPayout.deleteMany({ where: { batchId: epoch.id } }); await prisma.mixerBatch.delete({ where: { id: epoch.id } }).catch(() => {}); }
    if (plain) { await prisma.poolPayout.deleteMany({ where: { userId: plain.id } }); await prisma.poolNote.deleteMany({ where: { userId: plain.id } }); }
    if (batch) { await prisma.withdrawal.deleteMany({ where: { batchId: batch.id } }); await prisma.settlementBatch.delete({ where: { id: batch.id } }).catch(() => {}); }
    for (const u of [admin, mod, plain]) if (u?.id) { await prisma.withdrawal.deleteMany({ where: { userId: u.id } }); await prisma.user.delete({ where: { id: u.id } }).catch(() => {}); }
  } catch (e) { console.log('cleanup warn', e?.message); }
  await prisma.$disconnect().catch(() => undefined);
}
console.log(FAILED === 0 ? 'ALL ADMIN-PAGINATION CHECKS PASSED' : 'SOME ADMIN-PAGINATION CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
