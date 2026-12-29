/**
 * Audit-hardening dynamic suite (Parts 2/3/5/6/7) — run INSIDE Docker against the live API:
 *   docker compose exec -T api node --test scripts/audit-hardening-dynamic-test.mjs
 * Uses real HTTP API calls + in-container service calls. The signer broadcast is stubbed at the
 * WalletProvider boundary (providerRef.releaseEscrow) to simulate signer success/failure without
 * moving real funds; all DB/ledger/TOTP/Redis behavior under test is the real production code.
 * Deposit-lock state is seeded via Prisma (no fake chain deposits are credited through the API).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PrismaClient } from '@prisma/client';
import { totpCodeAt } from '../dist/utils/totp.js';
import { getRedis, closeRedis } from '../dist/utils/redis.js';
import { walletService } from '../dist/services/wallet.service.js';
import { EscrowService } from '../dist/services/escrow.service.js';
import { env } from '../dist/config/env.js';
import { NETWORK_ASSETS, POOL_DENOMINATIONS } from '../dist/config/networks.js';
import { btcOutputsFromEsploraTx } from '../dist/services/chain.service.js';
import { platformFeeWalletFor } from '../dist/config/fees.js';

const prisma = new PrismaClient();
const BASE = process.env.API_BASE || 'http://127.0.0.1:3000';
const suffix = Date.now().toString(36);
const pw = 'TestPass1!xyz';
const escrow = new EscrowService();
const results = [];
function check(name, cond, extra = '') {
  results.push({ name, pass: Boolean(cond), extra: String(extra).slice(0, 400) });
  console.log(`# ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ' :: ' + String(extra).slice(0, 300)}`);
}
async function req(method, path, body, token) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
async function mkUser(prefix) {
  const email = `${prefix}.${suffix}@test.local`;
  let r = await req('POST', '/api/auth/register', { email, password: pw, firstName: 'T' });
  const id = r.json?.data?.user?.id;
  assert.ok(id, 'register failed: ' + r.text);
  await prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  r = await req('POST', '/api/auth/login', { email, password: pw });
  return { id, email, token: r.json?.data?.accessToken };
}
/** Test-speed helper: rewind totpLastStep so a current-step code is fresh (test DB only). */
async function totpFor(user, secret) {
  const step = Math.floor(Date.now() / 1000 / 30);
  await prisma.user.update({ where: { id: user.id }, data: { totpLastStep: BigInt(step - 1) } });
  return totpCodeAt(secret, step * 30);
}
async function enrollTotp(user) {
  const r = await req('POST', '/api/auth/2fa/enroll', {}, user.token);
  assert.equal(r.status, 200, 'enroll: ' + r.text);
  const secret = r.json.data.secret;
  const step = Math.floor(Date.now() / 1000 / 30);
  const c = await req('POST', '/api/auth/2fa/confirm', { code: totpCodeAt(secret, step * 30) }, user.token);
  assert.equal(c.status, 200, 'confirm totp: ' + c.text);
  return secret;
}

test('audit hardening dynamic suite (Docker only)', async () => {
  const createdUserIds = [];
  const createdOrderIds = [];
  const realRelease = walletService.providerRef.releaseEscrow.bind(walletService.providerRef);
  const realSend = walletService.providerRef.send.bind(walletService.providerRef);
  const feeSends = [];
  walletService.providerRef.send = async (a) => { feeSends.push(a); return { txHash: '0x' + 'ef'.repeat(32) }; };
  let mode = 'ok'; // ok | fail-once | fail-always
  walletService.providerRef.releaseEscrow = async (a) => {
    if (mode === 'fail-always') throw new Error('SIGNER_DOWN simulated broadcast failure');
    if (mode === 'fail-once') { mode = 'fail-always'; throw new Error('SIGNER_TIMEOUT simulated'); }
    return { releaseTxHash: '0x' + 'cd'.repeat(32) };
  };
  try {
    // ---------- Config / multi-instance wiring ----------
    check('REDIS_URL configured in api container', Boolean(process.env.REDIS_URL), process.env.REDIS_URL);
    check('PROCESS_ROLE=api in compose (worker consumes jobs)', process.env.PROCESS_ROLE === 'api', process.env.PROCESS_ROLE);
    check('JOB_QUEUE=bullmq transport enabled', (env.JOB_QUEUE ?? 'bullmq') === 'bullmq');
    check('TOTP_STEP_UP_ON_RELEASE enabled', env.TOTP_STEP_UP_ON_RELEASE === true, String(env.TOTP_STEP_UP_ON_RELEASE));
    const redis = getRedis();
    check('shared Redis client available', Boolean(redis));
    if (redis) check('Redis PING ok', (await redis.ping()) === 'PONG');

    // ---------- Users + category/listing/order setup through real HTTP ----------
    const seller = await mkUser('ahseller'); createdUserIds.push(seller.id);
    const buyer = await mkUser('ahbuyer'); createdUserIds.push(buyer.id);
    const sellerSecret = await enrollTotp(seller);
    const buyerSecret = await enrollTotp(buyer);
    check('seller+buyer TOTP enrolled', Boolean(sellerSecret && buyerSecret));

    // ---------- Native-only custody + always-on mixer ----------
    check('native-only: TRON=[TRX], SOLANA=[SOL], EVM native only',
      JSON.stringify(NETWORK_ASSETS.TRON) === '["TRX"]' && JSON.stringify(NETWORK_ASSETS.SOLANA) === '["SOL"]' && !Object.values(NETWORK_ASSETS).flat().includes('USDT') && !Object.values(NETWORK_ASSETS).flat().includes('USDC'));
    check('native-only: no token pool denominations', !POOL_DENOMINATIONS.TRON.USDT && !POOL_DENOMINATIONS.SOLANA.USDT && !POOL_DENOMINATIONS.SOLANA.USDC);
    const tokenTopup = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'TRON', asset: 'USDT' }, buyer.token);
    check('native-only: TRON/USDT top-up rejected UNSUPPORTED', tokenTopup.status === 400 && /UNSUPPORTED/.test(tokenTopup.text), tokenTopup.text);
    const poolIntent = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'SEPOLIA', asset: 'ETH', denomination: '0.1' }, buyer.token);
    check('mixer always-on: pool deposit-intent works without env flag', poolIntent.status === 201 && !!poolIntent.json?.data?.intentId, poolIntent.text);
    check('fee wallet configured for SEPOLIA', Boolean(platformFeeWalletFor('SEPOLIA', 'ETH')), JSON.stringify(platformFeeWalletFor('SEPOLIA', 'ETH')));
    check('fee bps bounded 100..200 (1%-2%)', env.ESCROW_FEE_BPS >= 100 && env.ESCROW_FEE_BPS <= 200, String(env.ESCROW_FEE_BPS));

    let cats = await req('GET', '/api/admin/categories');
    let catId = cats.json?.data?.[0]?.id;
    if (!catId) {
      const a = await req('POST', '/api/auth/login', { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD });
      const cr = await req('POST', '/api/admin/categories', { name: 'Audit Test ' + suffix, slug: 'audit-' + suffix }, a.json?.data?.accessToken);
      catId = cr.json?.data?.id;
    }
    if (!catId) {
      // Fresh DB without a seeded admin: create the test category directly.
      const row = await prisma.category.create({ data: { name: 'Audit Test ' + suffix, slug: 'audit-' + suffix } });
      catId = row.id;
    }
    assert.ok(catId, 'category');
    const lst = await req('POST', '/api/listings', { title: 'Audit hardening listing', description: 'Dynamic audit hardening test listing.', price: 50, currency: 'USD', asset: 'ETH', categoryId: catId, status: 'ACTIVE' }, seller.token);
    const listingId = lst.json?.data?.id;
    check('listing created via HTTP', lst.status === 201 && !!listingId, lst.text);
    const ord = await req('POST', '/api/orders', { listingId, message: 'interested' }, buyer.token);
    const orderId = ord.json?.data?.id; createdOrderIds.push(orderId);
    check('order created via HTTP', ord.status === 201 && !!orderId, ord.text);
    const acc = await req('PATCH', '/api/orders/' + orderId + '/status', { status: 'ACCEPTED' }, seller.token);
    check('seller ACCEPTED via HTTP', acc.status === 200, acc.text);

    // Buyer payout preregistration (TOTP step-up) + seller setup (SEPOLIA native pair, no RPC send involved)
    const payoutAddr = '0x52908400098527886E0F7030069857D2E4169EE7';
    const pr = await req('POST', '/api/escrow/payout-address', { network: 'SEPOLIA', asset: 'ETH', address: payoutAddr, totpCode: await totpFor(buyer, buyerSecret) }, buyer.token);
    check('buyer payout preregistered with TOTP step-up', pr.status === 201, pr.text);
    // Seller-chosen unregistered payout at setup must be rejected
    const badSetup = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'SEPOLIA', asset: 'ETH', amount: '50', payoutAddress: '0x1111111111111111111111111111111111111111' }, seller.token);
    check('setup rejects seller-supplied unregistered payout', badSetup.status === 400 && /preregistered/i.test(badSetup.text), badSetup.text);
    const setup = await req('POST', '/api/escrow/orders/' + orderId + '/setup', { network: 'SEPOLIA', asset: 'ETH', amount: '50', payoutAddress: payoutAddr }, seller.token);
    check('seller setup -> AWAITING_DEPOSIT', setup.status === 200 && setup.json?.data?.status === 'AWAITING_DEPOSIT', setup.text);

    // Seed locked/fiat-sent state directly (simulates a verified deposit + buyer fiat payment)
    await prisma.$transaction(async (tx) => {
      await tx.escrowLedgerEntry.create({ data: { orderId, userId: seller.id, entryType: 'ESCROW_LOCK', account: 'escrow:' + orderId, counterAccount: 'user:' + seller.id + ':available', amount: '50', asset: 'ETH', network: 'SEPOLIA', txRef: 'seed_lock_' + suffix, idempotencyKey: 'seed-lock:' + orderId, memo: 'test seed lock' } });
      await tx.order.update({ where: { id: orderId }, data: { status: 'FIAT_SENT', lockedAmount: '50', autoReleaseAt: new Date(Date.now() - 1000) } });
    });

    // ---------- Part 7: TOTP step-up on seller confirmFiatReceived ----------
    let rejected = null;
    try { await escrow.confirmFiatReceived(orderId, { id: seller.id, role: 'USER' }, { payoutAddress: payoutAddr }); }
    catch (e) { rejected = e; }
    const afterNoCode = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const releaseEntries0 = await prisma.escrowLedgerEntry.count({ where: { orderId, entryType: 'ESCROW_RELEASE' } });
    check('TOTP rejection: confirm-fiat without code blocked', rejected && /authenticator code is required/i.test(rejected.message), rejected?.message);
    check('TOTP rejection: no side effects (still FIAT_SENT, no release ledger)', afterNoCode.status === 'FIAT_SENT' && releaseEntries0 === 0, afterNoCode.status + '/' + releaseEntries0);

    // ---------- Part 6: broadcast failure after claim -> rollback + safe retry ----------
    mode = 'fail-once';
    const firstCode = await totpFor(seller, sellerSecret);
    let failErr = null;
    try { await escrow.confirmFiatReceived(orderId, { id: seller.id, role: 'USER' }, { payoutAddress: payoutAddr, totpCode: firstCode }); }
    catch (e) { failErr = e; }
    const afterFail = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const reversalCount = await prisma.escrowLedgerEntry.count({ where: { orderId, idempotencyKey: { startsWith: 'release-reversal:' } } });
    const buyerBalAfterFail = await escrow.walletBalance(buyer.id, 'SEPOLIA', 'ETH');
    check('broadcast failure: clear error, claim rolled back', failErr && /rolled back/i.test(failErr.message), failErr?.message);
    check('broadcast failure: order restored to FIAT_SENT', afterFail.status === 'FIAT_SENT' && !afterFail.releasedTxHash, afterFail.status);
    check('broadcast failure: exactly 1 reversal, buyer balance net 0', reversalCount === 1 && buyerBalAfterFail === '0', `rev=${reversalCount} bal=${buyerBalAfterFail}`);

    // Replay of the consumed code must be blocked before any new claim
    let replayErr = null;
    try { await escrow.confirmFiatReceived(orderId, { id: seller.id, role: 'USER' }, { payoutAddress: payoutAddr, totpCode: firstCode }); }
    catch (e) { replayErr = e; }
    check('TOTP rejection: replayed release code blocked', replayErr && /invalid or previously used/i.test(replayErr.message), replayErr?.message);

    // Retry with a fresh code now succeeds; net effect is exactly one payout credit
    mode = 'ok';
    const done = await escrow.confirmFiatReceived(orderId, { id: seller.id, role: 'USER' }, { payoutAddress: payoutAddr, totpCode: await totpFor(seller, sellerSecret) });
    const buyerBal = await escrow.walletBalance(buyer.id, 'SEPOLIA', 'ETH');
    const netRelease = await escrow.walletBalance(buyer.id, 'SEPOLIA', 'ETH');
    check('release retry: order COMPLETED with txHash', done.status === 'COMPLETED' && !!done.releasedTxHash, done.status + '/' + done.releasedTxHash);
    check('release retry: buyer net credited once (49.5 after 100bps fee)', netRelease === '49.5' && buyerBal === '49.5', netRelease);
    const audits = await prisma.auditLog.count({ where: { orderId, action: 'RELEASE_FAILED_ROLLBACK' } });
    check('audit: RELEASE_FAILED_ROLLBACK row written', audits >= 1, 'count=' + audits);
    const feeForOrder1 = feeSends.filter((s) => s.correlationId === 'order_fee_' + orderId);
    check('platform fee broadcast to fee wallet (0.5 = 1% of 50)', feeForOrder1.length === 1 && feeForOrder1[0].amount === '0.5' && feeForOrder1[0].toAddress === platformFeeWalletFor('SEPOLIA', 'ETH'), JSON.stringify(feeForOrder1));

    // Double-invoke auto-release on the completed order + concurrent auto-release on a second order
    const dup = await escrow.autoReleaseOrder(orderId);
    check('auto-release double-invoke: no-op on completed order', dup && (dup.skipped || dup.duplicate || dup === null), JSON.stringify(dup));

    // Second order for concurrent auto-release + no-op timers
    const lst2 = await req('POST', '/api/listings', { title: 'Audit hardening listing two', description: 'Second dynamic audit hardening listing.', price: 50, currency: 'USD', asset: 'ETH', categoryId: catId, status: 'ACTIVE' }, seller.token);
    const ord2 = await req('POST', '/api/orders', { listingId: lst2.json?.data?.id, message: 'x' }, buyer.token);
    const order2 = ord2.json?.data?.id; createdOrderIds.push(order2);
    await req('PATCH', '/api/orders/' + order2 + '/status', { status: 'ACCEPTED' }, seller.token);
    await req('POST', '/api/escrow/orders/' + order2 + '/setup', { network: 'SEPOLIA', asset: 'ETH', amount: '50', payoutAddress: payoutAddr }, seller.token);
    await prisma.$transaction(async (tx) => {
      await tx.escrowLedgerEntry.create({ data: { orderId: order2, userId: seller.id, entryType: 'ESCROW_LOCK', account: 'escrow:' + order2, counterAccount: 'user:' + seller.id + ':available', amount: '50', asset: 'ETH', network: 'SEPOLIA', txRef: 'seed_lock2_' + suffix, idempotencyKey: 'seed-lock:' + order2, memo: 'test seed lock 2' } });
      await tx.order.update({ where: { id: order2 }, data: { status: 'FIAT_SENT', lockedAmount: '50', autoReleaseAt: new Date(Date.now() - 1000) } });
    });
    const conc = await Promise.allSettled([escrow.autoReleaseOrder(order2), escrow.autoReleaseOrder(order2), escrow.autoReleaseOrder(order2), escrow.autoReleaseOrder(order2)]);
    const bal2 = await escrow.walletBalance(buyer.id, 'SEPOLIA', 'ETH');
    const ord2Final = await prisma.order.findUniqueOrThrow({ where: { id: order2 } });
    check('concurrent auto-release: no 500s beyond duplicate handling', conc.every((c) => c.status === 'fulfilled' || /already claimed|already released|concurrently|modified concurrently/i.test(String(c.reason?.message || ''))), JSON.stringify(conc.map((c) => c.status)));
    check('concurrent auto-release: exactly one net payout (total 99)', ord2Final.status === 'COMPLETED' && bal2 === '99', ord2Final.status + '/' + bal2);

    // Timer not reached / not FIAT_SENT -> no-op (fresh order3 in CRYPTO_LOCKED)
    const noop = await escrow.autoReleaseOrder(order2);
    check('auto-release no-op: completed order skipped', Boolean(noop && (noop.skipped || noop.duplicate || noop === null)), JSON.stringify(noop));

    // ---------- Cancel unfinished order: locked crypto returns to seller ----------
    const lst3 = await req('POST', '/api/listings', { title: 'Audit hardening listing three', description: 'Third dynamic audit hardening listing.', price: 50, currency: 'USD', asset: 'ETH', categoryId: catId, status: 'ACTIVE' }, seller.token);
    const ord3 = await req('POST', '/api/orders', { listingId: lst3.json?.data?.id, message: 'x' }, buyer.token);
    const order3 = ord3.json?.data?.id; createdOrderIds.push(order3);
    await req('PATCH', '/api/orders/' + order3 + '/status', { status: 'ACCEPTED' }, seller.token);
    await req('POST', '/api/escrow/orders/' + order3 + '/setup', { network: 'SEPOLIA', asset: 'ETH', amount: '50', payoutAddress: payoutAddr }, seller.token);
    await prisma.$transaction(async (tx) => {
      await tx.escrowLedgerEntry.create({ data: { orderId: order3, userId: seller.id, entryType: 'ESCROW_LOCK', account: 'escrow:' + order3, counterAccount: 'user:' + seller.id + ':available', amount: '50', asset: 'ETH', network: 'SEPOLIA', txRef: 'seed_lock3_' + suffix, idempotencyKey: 'seed-lock:' + order3, memo: 'test seed lock 3' } });
      await tx.order.update({ where: { id: order3 }, data: { status: 'CRYPTO_LOCKED', lockedAmount: '50' } });
    });
    const sellerBalBefore = await escrow.walletBalance(seller.id, 'SEPOLIA', 'ETH');
    const cancelRes = await req('POST', '/api/escrow/orders/' + order3 + '/cancel', {}, buyer.token);
    const sellerBalAfter = await escrow.walletBalance(seller.id, 'SEPOLIA', 'ETH');
    const ord3Final = await prisma.order.findUniqueOrThrow({ where: { id: order3 } });
    check('cancel locked order: status CANCELLED', cancelRes.status === 200 && ord3Final.status === 'CANCELLED', cancelRes.text + ' / ' + ord3Final.status);
    // seller delta: lock(-50 at seed) then refund(+50) -> balance increases by exactly 50 vs pre-cancel
    check('cancel locked order: crypto returned to seller (+50)', sellerBalAfter !== sellerBalBefore && (parseFloat(sellerBalAfter) - parseFloat(sellerBalBefore)) === 50, `${sellerBalBefore} -> ${sellerBalAfter}`);
    const cancelAgain = await req('POST', '/api/escrow/orders/' + order3 + '/cancel', {}, buyer.token);
    check('cancel locked order: second cancel rejected (terminal)', cancelAgain.status === 400, cancelAgain.text);

    // ---------- Part 3: Redis discussion store (HTTP write, Redis keys, HTTP read) ----------
    const dc = await req('POST', '/api/escrow/orders/' + orderId + '/discussion', {}, buyer.token);
    check('discussion create via HTTP', dc.status === 201 && !!dc.json?.data?.discussionId, dc.text);
    const dp = await req('POST', '/api/escrow/orders/' + orderId + '/discussion/messages', { content: 'hello from audit test' }, seller.token);
    check('discussion post via HTTP', dp.status === 201, dp.text);
    let redisLen = -1;
    if (redis) redisLen = await redis.llen(`escrow:disc:${orderId}:msgs`);
    check('discussion persisted in Redis list (not Postgres)', redisLen >= 1, 'llen=' + redisLen);
    const dl = await req('GET', '/api/escrow/orders/' + orderId + '/discussion/messages?page=1&limit=10', undefined, buyer.token);
    check('discussion list via HTTP returns Redis message', dl.status === 200 && JSON.stringify(dl.json).includes('hello from audit test'), dl.text);

    // ---------- Part 2: EVM fee-cap abort (stub JSON-RPC reporting huge base fee) ----------
    const { evmNativeSend } = await import('../dist/signer/chains.js');
    const rpcStub = createServer((rq, rs) => {
      let body = '';
      rq.on('data', (c) => (body += c));
      rq.on('end', () => {
        let id = 1; let method = '';
        try { const j = JSON.parse(body || '{}'); id = j.id ?? 1; method = j.method ?? ''; } catch {}
        const reply = (result) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify({ jsonrpc: '2.0', id, result })); };
        if (method === 'eth_chainId') return reply('0xaa36a7');
        if (method === 'eth_estimateGas') return reply('0x5208');
        if (method === 'eth_maxPriorityFeePerGas') return reply('0x3b9aca00');
        if (method === 'eth_feeHistory') return reply({ oldestBlock: '0x1', baseFeePerGas: ['0x174876e800', '0x174876e800'], gasUsedRatio: [0.5], reward: [['0x3b9aca00']] });
        if (method === 'eth_blockNumber') return reply('0x2');
        if (method === 'eth_gasPrice') return reply('0x174876e800');
        return reply('0x0');
      });
    });
    await new Promise((res) => rpcStub.listen(0, '127.0.0.1', res));
    const rpcPort = rpcStub.address().port;
    const prevRpc = process.env.SEPOLIA_RPC_URL; const prevCap = process.env.EVM_MAX_FEE_GWEI;
    process.env.SEPOLIA_RPC_URL = `http://127.0.0.1:${rpcPort}`;
    process.env.EVM_MAX_FEE_GWEI = '1'; // 1 gwei cap vs ~100 gwei stubbed base fee
    let feeErr = null;
    try {
      // Deterministic dummy key (test only, never funded; send must abort on fee cap before broadcast)
      await evmNativeSend({ network: 'SEPOLIA', privateKey: '0x' + '11'.repeat(32), to: payoutAddr, amount: '0.001' });
    } catch (e) { feeErr = e; }
    rpcStub.close();
    if (prevRpc === undefined) delete process.env.SEPOLIA_RPC_URL; else process.env.SEPOLIA_RPC_URL = prevRpc;
    if (prevCap === undefined) delete process.env.EVM_MAX_FEE_GWEI; else process.env.EVM_MAX_FEE_GWEI = prevCap;
    check('fee cap: EVM broadcast aborted with FEE_TOO_HIGH above cap', feeErr && (feeErr.code === 'FEE_TOO_HIGH' || /exceeds EVM_MAX_FEE_GWEI/.test(feeErr.message)), feeErr ? (feeErr.code + ': ' + feeErr.message) : 'no error');

    // ---------- BTC/XMR reliable verification ----------
    const btcParsed = btcOutputsFromEsploraTx({
      vout: [
        { value: 500000, scriptpubkey_address: 'tb1qother000000000000000000000000000000000' },
        { value: 100000, scriptpubkey_address: 'tb1qours0000000000000000000000000000000000' },
        { value: 250000, scriptpubkey_address: 'tb1qours0000000000000000000000000000000000' },
      ],
    }, 'tb1qours0000000000000000000000000000000000');
    check('BTC verify: credits only outputs paying our address (0.0035 of 0.0085 total)', btcParsed.receivedAmount === '0.0035', btcParsed.receivedAmount);
    const { chainService } = await import('../dist/services/chain.service.js');
    const xmrStub = createServer((rq, rs) => {
      let body = '';
      rq.on('data', (c) => (body += c));
      rq.on('end', () => {
        let id = 1; let method = '';
        try { const j = JSON.parse(body || '{}'); id = j.id ?? 1; method = j.method ?? ''; } catch {}
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        if (method === 'get_transfer_by_txid') {
          rs.end(JSON.stringify({ jsonrpc: '2.0', id, result: { transfers: [{ type: 'in', amount: 500000000000, address: '4divisionxmrtestaddress00000000000000000000000000000000000000000000000', confirmations: 12, double_spend_seen: false }] } }));
        } else rs.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
      });
    });
    await new Promise((res) => xmrStub.listen(0, '127.0.0.1', res));
    const prevXmrRpc = process.env.XMR_WALLET_RPC_URL;
    process.env.XMR_WALLET_RPC_URL = `http://127.0.0.1:${xmrStub.address().port}/json_rpc`;
    let xmrVerified = null; let xmrErr = null;
    try { xmrVerified = await chainService.verifyTx('MONERO', 'xmrtesttxhash'); } catch (e) { xmrErr = e; }
    xmrStub.close();
    if (prevXmrRpc === undefined) delete process.env.XMR_WALLET_RPC_URL; else process.env.XMR_WALLET_RPC_URL = prevXmrRpc;
    check('XMR verify via wallet RPC: amount+address decrypted (0.5 XMR, 12 confs)', xmrVerified && xmrVerified.receivedAmount === '0.5' && xmrVerified.confirmations === 12 && xmrVerified.toAddress.startsWith('4'), xmrErr ? xmrErr.message : JSON.stringify(xmrVerified));

    // ---------- Part 5: money rate limit still trips (Redis-backed store) ----------
    const burst = await Promise.all(Array.from({ length: env.RATE_LIMIT_MONEY_MAX + 3 }, () =>
      req('POST', '/api/escrow/payout-address', { network: 'SEPOLIA', asset: 'ETH', address: '0x2222222222222222222222222222222222222222' }, seller.token)));
    check('money rate limit: excessive requests get 429', burst.some((r) => r.status === 429), JSON.stringify(burst.map((r) => r.status)));
  } finally {
    walletService.providerRef.releaseEscrow = realRelease;
    walletService.providerRef.send = realSend;
    // Cleanup (Redis discussion keys + DB rows)
    try {
      if (redis) for (const oid of createdOrderIds.filter(Boolean)) await redis.del(`escrow:disc:${oid}:meta`, `escrow:disc:${oid}:msgs`);
    } catch {}
    try {
      await prisma.discussionAccessLog.deleteMany({ where: { orderId: { in: createdOrderIds.filter(Boolean) } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds.filter(Boolean) } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    } catch {}
    await closeRedis().catch(() => undefined);
    await prisma.$disconnect();
  }
  const failed = results.filter((r) => !r.pass);
  console.log('\n--- AUDIT HARDENING RESULTS ---');
  console.log(`PASS ${results.length - failed.length} FAIL ${failed.length}`);
  assert.equal(failed.length, 0, failed.map((f) => f.name + ': ' + f.extra).join(' | '));
});
