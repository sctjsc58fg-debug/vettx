/**
 * Behavioral checks for signer-side transaction authorization / daily limits /
 * approval signatures. Run against an ISOLATED Postgres schema, e.g.:
 *   DATABASE_URL="postgresql://...@db:5432/p2p_marketplace?schema=signer_authz_test" \
 *     npx prisma db push --skip-generate && npx tsx tests/signer-authz-inner.ts
 */
import { PrismaClient } from '@prisma/client';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  autoApproveFor, dailyGlobalLimitFor, dailyUserLimitFor, approvalMessage, authPayloadHash,
  verifyApproval, validateApproverKeysConfig, verifySendRecord, createAuthorization,
  consumeAuthorizationAndReserve, releaseDailySpend,
} from '../src/signer/authorization.js';
import { claimBroadcast, completeBroadcast, payloadHash } from '../src/signer/idempotency.js';
import { parseDecimalToBigInt } from '../src/utils/money.js';
import { deriveKeys } from '../src/utils/address.js';

const prisma = new PrismaClient({ log: ['error'] });
let passed = 0;
function assert(cond: any, msg: string) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); passed++; }
function eqBig(a: bigint, b: string, msg: string) { const want = parseDecimalToBigInt(b); assert(a === want, msg + ' (got ' + a + ', want ' + want + ')'); }
async function expectCode(fn: () => Promise<any>, code: string, label: string) {
  try { await fn(); } catch (e: any) {
    assert(e?.code === code, label + ': expected ' + code + ', got ' + e?.code + ' (' + e?.message + ')');
    return;
  }
  throw new Error('ASSERT FAILED: ' + label + ': expected rejection ' + code + ' but succeeded');
}

const FEE_WALLET = '0x52908400098527886E0F7030069857D2E4169EE7';
const PAYOUT = '0x' + '1'.repeat(40);
const PAYOUT2 = '0x' + '2'.repeat(40);
const MASTER = 'test-master-secret-0123456789abcdef0123456789abcdef';

function setPolicyEnv(overrides: Record<string, string | undefined>) {
  const keys = ['SIGNER_AUTO_APPROVE_ETH','SIGNER_DAILY_MAX_ETH','SIGNER_DAILY_USER_MAX_ETH','SIGNER_APPROVER_PUBLIC_KEYS','SIGNER_APPROVAL_MAX_TTL_SEC','SIGNER_AUTH_TTL_SEC','SIGNER_AUTO_APPROVE_DEFAULT','SIGNER_DAILY_MAX_DEFAULT','SIGNER_DAILY_USER_MAX_DEFAULT'];
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, overrides);
}

async function main() {
  // ---------- A. pure config/limit helpers ----------
  eqBig(autoApproveFor('BTC', {}), '0.01', 'default auto-approve BTC');
  eqBig(autoApproveFor('ETH', {}), '0.1', 'default auto-approve ETH');
  eqBig(autoApproveFor('XMR', {}), '1', 'default auto-approve XMR');
  eqBig(autoApproveFor('BTC', { SIGNER_AUTO_APPROVE_BTC: '0.005' }), '0.005', 'per-asset auto-approve override');
  eqBig(autoApproveFor('BTC', { SIGNER_AUTO_APPROVE_BTC: '', SIGNER_AUTO_APPROVE_DEFAULT: '0.02' }), '0.02', 'empty per-asset falls back to default');
  eqBig(autoApproveFor('BTC', { SIGNER_AUTO_APPROVE_BTC: 'not-a-number' }), '0', 'invalid auto-approve fails closed to 0');
  assert(autoApproveFor('DOGE', {}) === 0n, 'unknown asset auto-approve fails closed to 0');
  eqBig(dailyGlobalLimitFor('BTC', {}), '0.05', 'default global daily BTC');
  eqBig(dailyUserLimitFor('XMR', {}), '2', 'default per-user daily XMR');
  eqBig(dailyGlobalLimitFor('ETH', { SIGNER_DAILY_MAX_ETH: '', SIGNER_DAILY_MAX_DEFAULT: '3' }), '3', 'empty per-asset daily falls back to default');
  assert(validateApproverKeysConfig({ SIGNER_APPROVER_PUBLIC_KEYS: '{bad json' }).length > 0, 'malformed approver JSON rejected');

  // keys for approval tests
  const ed = generateKeyPairSync('ed25519');
  const edPubSpkiB64 = ed.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const edPubRawB64 = Buffer.from((ed.publicKey.export({ format: 'jwk' }) as any).x, 'base64url').toString('base64');
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPubB64 = ec.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert(validateApproverKeysConfig({ SIGNER_APPROVER_PUBLIC_KEYS: JSON.stringify({ k1: edPubSpkiB64, k3: edPubRawB64 }) }).length === 0, 'valid Ed25519 approver keys accepted (SPKI + raw)');
  assert(validateApproverKeysConfig({ SIGNER_APPROVER_PUBLIC_KEYS: JSON.stringify({ bad: ecPubB64 }) }).length > 0, 'non-Ed25519 approver key rejected at startup');

  // ---------- B. payload hash binding ----------
  const corrSmall = 'withdrawal_wd-small';
  const payloadSmall = { fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH', amount: '0.05', toAddress: PAYOUT, fromIndex: 0 };
  const h0 = authPayloadHash(corrSmall, payloadSmall);
  assert(authPayloadHash(corrSmall, { ...payloadSmall }) === h0, 'hash stable for identical payload');
  for (const [label, mut] of [
    ['correlationId', () => authPayloadHash('withdrawal_wd-other', payloadSmall)],
    ['fromUserId', () => authPayloadHash(corrSmall, { ...payloadSmall, fromUserId: 'buyer' })],
    ['network', () => authPayloadHash(corrSmall, { ...payloadSmall, network: 'ETHEREUM' as any })],
    ['asset', () => authPayloadHash(corrSmall, { ...payloadSmall, asset: 'BNB' })],
    ['amount', () => authPayloadHash(corrSmall, { ...payloadSmall, amount: '0.06' })],
    ['toAddress', () => authPayloadHash(corrSmall, { ...payloadSmall, toAddress: PAYOUT2 })],
    ['fromIndex', () => authPayloadHash(corrSmall, { ...payloadSmall, fromIndex: 1 })],
  ] as Array<[string, () => string]>) {
    assert(mut() !== h0, 'payload hash changes with ' + label);
  }

  // ---------- C. approval signature verification ----------
  const corrBig = 'withdrawal_wd-big';
  const payloadBig = { fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH', amount: '0.5', toAddress: PAYOUT, fromIndex: 0 };
  const now = Math.floor(Date.now() / 1000);
  const kEnv = { SIGNER_APPROVER_PUBLIC_KEYS: JSON.stringify({ k1: edPubSpkiB64, k3: edPubRawB64, bad: ecPubB64 }), SIGNER_APPROVAL_MAX_TTL_SEC: '300' };
  function makeApproval(keyId: string, key: any, corr: string, p: any, issuedAt: number, expiresAt: number, nonce = 'n1') {
    const msg = approvalMessage(corr, p, { issuedAt, expiresAt, nonce });
    return { keyId, signature: cryptoSign(null, Buffer.from(msg, 'utf8'), key).toString('base64'), issuedAt, expiresAt, nonce };
  }
  const goodApproval = makeApproval('k1', ed.privateKey, corrBig, payloadBig, now, now + 120);
  assert(verifyApproval(corrBig, payloadBig, goodApproval, kEnv).keyId === 'k1', 'valid Ed25519 approval accepted');
  const rawApproval = makeApproval('k3', ed.privateKey, corrBig, payloadBig, now, now + 120);
  assert(verifyApproval(corrBig, payloadBig, rawApproval, kEnv).keyId === 'k3', 'approval verified with raw 32-byte public key');
  await expectCode(async () => verifyApproval(corrBig, { ...payloadBig, amount: '0.6' }, goodApproval, kEnv), 'APPROVAL_INVALID', 'approval for different amount rejected');
  await expectCode(async () => verifyApproval(corrBig, { ...payloadBig, toAddress: PAYOUT2 }, goodApproval, kEnv), 'APPROVAL_INVALID', 'approval for different destination rejected');
  await expectCode(async () => verifyApproval('withdrawal_wd-other', payloadBig, goodApproval, kEnv), 'APPROVAL_INVALID', 'approval for different correlationId rejected');
  const expiredApproval = makeApproval('k1', ed.privateKey, corrBig, payloadBig, now - 200, now - 1);
  await expectCode(async () => verifyApproval(corrBig, payloadBig, expiredApproval, kEnv), 'APPROVAL_EXPIRED', 'expired approval rejected');
  const longApproval = makeApproval('k1', ed.privateKey, corrBig, payloadBig, now, now + 400);
  await expectCode(async () => verifyApproval(corrBig, payloadBig, longApproval, kEnv), 'APPROVAL_INVALID', 'approval TTL above max rejected');
  await expectCode(async () => verifyApproval(corrBig, payloadBig, { ...goodApproval, keyId: 'nope' }, kEnv), 'APPROVAL_INVALID', 'unknown approval keyId rejected');
  const ecApproval = makeApproval('bad', ec.privateKey, corrBig, payloadBig, now, now + 120);
  await expectCode(async () => verifyApproval(corrBig, payloadBig, ecApproval, kEnv), 'APPROVAL_INVALID', 'non-Ed25519 approver key rejected');
  await expectCode(async () => verifyApproval(corrBig, payloadBig, { ...goodApproval, signature: Buffer.from('tampered').toString('base64') }, kEnv), 'APPROVAL_INVALID', 'tampered signature rejected');

  // ---------- seed business records ----------
  await prisma.category.create({ data: { id: 'cat1', name: 'cat1', slug: 'cat1' } });
  await prisma.user.createMany({
    data: [
      { id: 'seller', email: 'seller@authz.test', passwordHash: 'x' },
      { id: 'buyer', email: 'buyer@authz.test', passwordHash: 'x' },
      { id: 'owner', email: 'owner@authz.test', passwordHash: 'x' },
    ],
  });
  await prisma.walletAccount.create({ data: { id: 'wa-seller', userId: 'seller' } });
  await prisma.listing.create({ data: { id: 'list1', title: 't', description: 'd', price: 100, sellerId: 'seller', categoryId: 'cat1' } });
  await prisma.order.create({
    data: {
      id: 'order1', listingId: 'list1', buyerId: 'buyer', sellerId: 'seller', status: 'RELEASED' as any,
      escrowNetwork: 'SEPOLIA' as any, escrowAsset: 'ETH' as any, buyerPayoutAddress: PAYOUT, lockedAmount: '1',
    },
  });
  const wdBase = { userId: 'seller', walletAccountId: 'wa-seller', network: 'SEPOLIA' as any, asset: 'ETH' as any, toAddress: PAYOUT, status: 'BROADCAST' as any };
  await prisma.withdrawal.createMany({
    data: [
      { ...wdBase, id: 'wd-small', amount: '0.05', idempotencyKey: 'wd-small' },
      { ...wdBase, id: 'wd-mid', amount: '0.06', idempotencyKey: 'wd-mid' },
      { ...wdBase, id: 'wd-big', amount: '0.5', idempotencyKey: 'wd-big' },
      { ...wdBase, id: 'wd-mixed', amount: '0.05', mixed: true, idempotencyKey: 'wd-mixed' },
    ],
  });
  await prisma.poolPayout.create({
    data: { id: 'pp1', userId: 'owner', network: 'SEPOLIA' as any, asset: 'ETH' as any, denomination: '0.2', toAddress: PAYOUT2, status: 'QUEUED' as any, requestKey: 'rk1', idempotencyKey: 'pp1' },
  });
  process.env.WALLET_MASTER_SECRET = MASTER;
  process.env.WALLET_MNEMONIC = '';
  process.env.PLATFORM_FEE_ADDRESSES_JSON = JSON.stringify({ SEPOLIA: FEE_WALLET });
  process.env.POOL_NETWORK_FEE_ETH = '0.001';
  const poolAddr = deriveKeys(MASTER, undefined, '__pool__', 'SEPOLIA' as any, 'ETH' as any, 0, 'tb').address;
  await prisma.poolNote.create({
    data: { id: 'note1', userId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH' as any, denomination: '0.1', commitmentHash: 'ch1', status: 'SWEEPING' as any, auditEnc: 'x' },
  });

  // ---------- D. DB-record binding ----------
  await verifySendRecord(payloadSmall, corrSmall);
  passed++;
  await expectCode(async () => verifySendRecord({ ...payloadSmall, amount: '0.051' }, corrSmall), 'TX_NOT_AUTHORIZED', 'withdrawal amount mismatch');
  await expectCode(async () => verifySendRecord({ ...payloadSmall, toAddress: PAYOUT2 }, corrSmall), 'TX_NOT_AUTHORIZED', 'withdrawal destination mismatch');
  await expectCode(async () => verifySendRecord({ ...payloadSmall, fromUserId: 'buyer' }, corrSmall), 'TX_NOT_AUTHORIZED', 'withdrawal owner mismatch');
  await expectCode(async () => verifySendRecord(payloadSmall, 'withdrawal_wd-mixed'), 'TX_NOT_AUTHORIZED', 'mixed withdrawal refused on direct path');
  await expectCode(async () => verifySendRecord(payloadSmall, 'withdrawal_does-not-exist'), 'TX_NOT_AUTHORIZED', 'missing withdrawal refused');
  await expectCode(async () => verifySendRecord(payloadSmall, 'something_else'), 'TX_NOT_AUTHORIZED', 'unknown correlationId prefix refused');
  await expectCode(async () => verifySendRecord(payloadSmall, 'withdrawal_'), 'TX_NOT_AUTHORIZED', 'empty withdrawal id refused');

  const relBase = { fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH', toAddress: PAYOUT, fromIndex: 0 };
  await verifySendRecord({ ...relBase, amount: '0.9' }, 'order_release_order1'); passed++;
  await verifySendRecord({ ...relBase, amount: '1' }, 'order_release_order1'); passed++;
  await expectCode(async () => verifySendRecord({ ...relBase, amount: '1.000000000000000001' }, 'order_release_order1'), 'TX_NOT_AUTHORIZED', 'release above locked escrow refused');
  await expectCode(async () => verifySendRecord({ ...relBase, amount: '0.9', toAddress: PAYOUT2 }, 'order_release_order1'), 'TX_NOT_AUTHORIZED', 'release to non-payout address refused');
  await expectCode(async () => verifySendRecord({ ...relBase, amount: '0.9', fromUserId: 'buyer' }, 'order_release_order1'), 'TX_NOT_AUTHORIZED', 'release from non-seller refused');
  await expectCode(async () => verifySendRecord({ ...relBase, amount: '0.9', asset: 'BNB' }, 'order_release_order1'), 'TX_NOT_AUTHORIZED', 'release asset mismatch refused');

  const feeBase = { fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH', toAddress: FEE_WALLET, fromIndex: 0 };
  await verifySendRecord({ ...feeBase, amount: '0.02' }, 'order_fee_order1'); passed++;
  await verifySendRecord({ ...feeBase, amount: '0.01' }, 'order_fee_order1'); passed++;
  await expectCode(async () => verifySendRecord({ ...feeBase, amount: '0.020000000000000001' }, 'order_fee_order1'), 'TX_NOT_AUTHORIZED', 'fee above 2% ceiling refused');
  await expectCode(async () => verifySendRecord({ ...feeBase, amount: '0.01', toAddress: PAYOUT }, 'order_fee_order1'), 'TX_NOT_AUTHORIZED', 'fee to non-fee wallet refused');

  await verifySendRecord({ fromUserId: '__pool__', network: 'SEPOLIA' as any, asset: 'ETH', amount: '0.2', toAddress: PAYOUT2, fromIndex: 0 }, 'pool_pp1'); passed++;
  await expectCode(async () => verifySendRecord({ fromUserId: '__pool__', network: 'SEPOLIA' as any, asset: 'ETH', amount: '0.1', toAddress: PAYOUT2, fromIndex: 0 }, 'pool_pp1'), 'TX_NOT_AUTHORIZED', 'pool payout below full denomination refused');
  await expectCode(async () => verifySendRecord({ fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH', amount: '0.2', toAddress: PAYOUT2, fromIndex: 0 }, 'pool_pp1'), 'TX_NOT_AUTHORIZED', 'pool payout from non-pool wallet refused');
  await expectCode(async () => verifySendRecord({ fromUserId: '__pool__', network: 'SEPOLIA' as any, asset: 'ETH', amount: '0.2', toAddress: PAYOUT, fromIndex: 0 }, 'pool_pp1'), 'TX_NOT_AUTHORIZED', 'pool payout destination mismatch refused');

  const sweepBase = { fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH', toAddress: poolAddr, fromIndex: 0 };
  await verifySendRecord({ ...sweepBase, amount: '0.101' }, 'pool_sweep_note1'); passed++;
  await expectCode(async () => verifySendRecord({ ...sweepBase, amount: '0.1' }, 'pool_sweep_note1'), 'TX_NOT_AUTHORIZED', 'pool sweep without network fee refused');
  await expectCode(async () => verifySendRecord({ ...sweepBase, amount: '0.101', toAddress: PAYOUT }, 'pool_sweep_note1'), 'TX_NOT_AUTHORIZED', 'pool sweep to non-pool address refused');
  await expectCode(async () => verifySendRecord({ ...sweepBase, amount: '0.101', fromUserId: '__pool__' }, 'pool_sweep_note1'), 'TX_NOT_AUTHORIZED', 'pool sweep from pool wallet refused');

  // ---------- E. authorization tokens, daily caps, refunds ----------
  setPolicyEnv({
    SIGNER_AUTO_APPROVE_ETH: '0.1',
    SIGNER_DAILY_MAX_ETH: '0.15',
    SIGNER_DAILY_USER_MAX_ETH: '0.10',
    SIGNER_AUTH_TTL_SEC: '60',
    SIGNER_APPROVAL_MAX_TTL_SEC: '300',
    SIGNER_APPROVER_PUBLIC_KEYS: JSON.stringify({ k1: edPubSpkiB64 }),
  });
  const day = new Date().toISOString().slice(0, 10);
  const payloadMid = { ...payloadSmall, amount: '0.06' };
  const corrMid = 'withdrawal_wd-mid';
  async function spent(scope: string): Promise<bigint> {
    const row = await prisma.signerDailySpend.findUnique({ where: { scope } });
    return row ? parseDecimalToBigInt(String(row.spent)) : 0n;
  }
  const gScope = 'global:ETH:' + day;
  const uScope = 'user:ETH:' + day + ':seller';

  await expectCode(async () => createAuthorization(corrBig, payloadBig), 'APPROVAL_REQUIRED', 'send above auto-approve requires approval');
  const tokenMid = await createAuthorization(corrMid, payloadMid);
  assert(!!tokenMid.authorizationId && !!tokenMid.expiresAt, 'authorize returns id + expiry');
  const tokenSmall = await createAuthorization(corrSmall, payloadSmall);
  assert(tokenSmall.authorizationId !== tokenMid.authorizationId, 'each authorization gets its own id');

  const res1 = await consumeAuthorizationAndReserve(tokenSmall.authorizationId, corrSmall, payloadSmall);
  assert(res1.day === day && res1.amountBig === parseDecimalToBigInt('0.05'), 'consume returns reservation day/amount');
  eqBig(await spent(gScope), '0.05', 'global daily spend reserved');
  eqBig(await spent(uScope), '0.05', 'per-user daily spend reserved');
  const authRow = await prisma.signerAuthorization.findUnique({ where: { id: tokenSmall.authorizationId } });
  assert(authRow?.status === 'CONSUMED' && !!authRow?.consumedAt, 'authorization marked CONSUMED');
  await expectCode(async () => consumeAuthorizationAndReserve(tokenSmall.authorizationId, corrSmall, payloadSmall), 'AUTHORIZATION_USED', 'token is single-use');

  // A token issued before the spend cannot push the user past their cap.
  await expectCode(async () => consumeAuthorizationAndReserve(tokenMid.authorizationId, corrMid, payloadMid), 'DAILY_LIMIT_EXCEEDED', 'per-user daily cap enforced at consumption');
  eqBig(await spent(gScope), '0.05', 'refused consumption does not change global spend');
  eqBig(await spent(uScope), '0.05', 'refused consumption does not change user spend');
  const midRow = await prisma.signerAuthorization.findUnique({ where: { id: tokenMid.authorizationId } });
  assert(midRow?.status === 'AUTHORIZED', 'rolled-back consumption leaves token AUTHORIZED (retryable until expiry)');
  await expectCode(async () => createAuthorization(corrMid, payloadMid), 'DAILY_LIMIT_EXCEEDED', 'authorize pre-check enforces daily cap');

  // Token bound to a different payload (but a real sendable record) is refused.
  setPolicyEnv({ SIGNER_AUTO_APPROVE_ETH: '0.1', SIGNER_DAILY_MAX_ETH: '10', SIGNER_DAILY_USER_MAX_ETH: '10', SIGNER_AUTH_TTL_SEC: '60' });
  const tokenForMid = await createAuthorization(corrMid, payloadMid);
  await expectCode(async () => consumeAuthorizationAndReserve(tokenForMid.authorizationId, corrSmall, payloadSmall), 'AUTHORIZATION_PAYLOAD_MISMATCH', 'token bound to another payload refused');
  await expectCode(async () => consumeAuthorizationAndReserve('no-such-token', corrSmall, payloadSmall), 'AUTHORIZATION_REQUIRED', 'unknown token refused');
  // refund + expired token
  await releaseDailySpend('ETH', 'seller', parseDecimalToBigInt('0.05'), day);
  eqBig(await spent(gScope), '0', 'releaseDailySpend refunds global spend');
  eqBig(await spent(uScope), '0', 'releaseDailySpend refunds per-user spend');
  const tokenExp = await createAuthorization(corrSmall, payloadSmall);
  await prisma.signerAuthorization.update({ where: { id: tokenExp.authorizationId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  await expectCode(async () => consumeAuthorizationAndReserve(tokenExp.authorizationId, corrSmall, payloadSmall), 'AUTHORIZATION_EXPIRED', 'expired token refused');
  // global cap
  setPolicyEnv({ SIGNER_AUTO_APPROVE_ETH: '0.1', SIGNER_DAILY_MAX_ETH: '0.10', SIGNER_DAILY_USER_MAX_ETH: '10', SIGNER_AUTH_TTL_SEC: '60' });
  const tokenG = await createAuthorization(corrSmall, payloadSmall);
  await consumeAuthorizationAndReserve(tokenG.authorizationId, corrSmall, payloadSmall);
  await expectCode(async () => createAuthorization(corrMid, payloadMid), 'DAILY_LIMIT_EXCEEDED', 'global daily cap enforced');
  await releaseDailySpend('ETH', 'seller', parseDecimalToBigInt('0.05'), day);
  eqBig(await spent(gScope), '0', 'global spend refunded back to zero');

  // approval accepted above the auto-approve threshold
  setPolicyEnv({ SIGNER_AUTO_APPROVE_ETH: '0.1', SIGNER_DAILY_MAX_ETH: '1', SIGNER_DAILY_USER_MAX_ETH: '1', SIGNER_AUTH_TTL_SEC: '60', SIGNER_APPROVAL_MAX_TTL_SEC: '300', SIGNER_APPROVER_PUBLIC_KEYS: JSON.stringify({ k1: edPubSpkiB64 }) });
  const freshBig = makeApproval('k1', ed.privateKey, corrBig, payloadBig, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000) + 120, 'nonce-big');
  const tokenBig = await createAuthorization(corrBig, payloadBig, freshBig);
  // Without the approval passed through, the API's authorize call reuses the
  // unexpired pre-approved token for the exact same payload (operator handoff).
  const reuse = await createAuthorization(corrBig, payloadBig);
  assert(reuse.authorizationId === tokenBig.authorizationId, 'API authorize reuses operator pre-approved token for exact payload');
  await expectCode(async () => createAuthorization(corrBig, { ...payloadBig, amount: '0.4' }), 'TX_NOT_AUTHORIZED', 'pre-approved token is not reused for a different payload');
  await consumeAuthorizationAndReserve(tokenBig.authorizationId, corrBig, payloadBig);
  eqBig(await spent(gScope), '0.5', 'approved large send reserved');
  await releaseDailySpend('ETH', 'seller', parseDecimalToBigInt('0.5'), day);

  // ---------- F. approval is re-verified at consumption (DB-forgery resistance) ----------
  // A non-null approvalKeyId alone must NOT authorize a send, even when the row
  // is written directly in the database.
  const forgedMid = await createAuthorization(corrMid, payloadMid);
  await prisma.signerAuthorization.update({ where: { id: forgedMid.authorizationId }, data: { approvalKeyId: 'k1' } });
  await expectCode(async () => consumeAuthorizationAndReserve(forgedMid.authorizationId, corrMid, payloadMid), 'APPROVAL_INVALID', 'forged approvalKeyId without signature refused at consumption');
  eqBig(await spent(gScope), '0', 'forged approval reserved nothing');
  const nowSec = Math.floor(Date.now() / 1000);
  const forgedBigRow = await prisma.signerAuthorization.create({
    data: {
      correlationId: corrBig, payloadHash: authPayloadHash(corrBig, payloadBig), fromUserId: 'seller', network: 'SEPOLIA' as any, asset: 'ETH' as any,
      amount: '0.5', toAddress: PAYOUT, fromIndex: 0, approvalKeyId: 'k1', status: 'AUTHORIZED', expiresAt: new Date(Date.now() + 60_000),
    },
  });
  await expectCode(async () => consumeAuthorizationAndReserve(forgedBigRow.id, corrBig, payloadBig), 'APPROVAL_INVALID', 'forged above-threshold authorization refused at consumption');
  await prisma.signerAuthorization.update({ where: { id: forgedBigRow.id }, data: { approvalSignature: Buffer.from('garbage').toString('base64'), approvalIssuedAt: nowSec, approvalExpiresAt: nowSec + 120, approvalNonce: 'x' } });
  await expectCode(async () => consumeAuthorizationAndReserve(forgedBigRow.id, corrBig, payloadBig), 'APPROVAL_INVALID', 'forged signature refused at consumption');
  // Legitimate approval proof at issuance, then tampered in the DB before consumption.
  const tamperApproval = makeApproval('k1', ed.privateKey, corrBig, payloadBig, nowSec, nowSec + 120, 'nonce-tamper');
  const tokenTamper = await createAuthorization(corrBig, payloadBig, tamperApproval);
  const stored = await prisma.signerAuthorization.findUnique({ where: { id: tokenTamper.authorizationId } });
  assert(!!stored?.approvalSignature && stored.approvalIssuedAt === nowSec && stored.approvalExpiresAt === nowSec + 120, 'approval proof persisted with the authorization');
  await prisma.signerAuthorization.update({ where: { id: tokenTamper.authorizationId }, data: { approvalSignature: Buffer.from('tampered').toString('base64') } });
  await expectCode(async () => consumeAuthorizationAndReserve(tokenTamper.authorizationId, corrBig, payloadBig), 'APPROVAL_INVALID', 'tampered stored approval proof refused at consumption');
  // Strip the approval proof from an approved row entirely.
  await prisma.signerAuthorization.update({ where: { id: tokenTamper.authorizationId }, data: { approvalSignature: null, approvalIssuedAt: null, approvalExpiresAt: null, approvalNonce: null } });
  await expectCode(async () => consumeAuthorizationAndReserve(tokenTamper.authorizationId, corrBig, payloadBig), 'APPROVAL_INVALID', 'stripped approval proof refused at consumption');
  // A forged DB row is not reused as an operator pre-approval either.
  await expectCode(async () => createAuthorization(corrBig, payloadBig), 'APPROVAL_REQUIRED', 'forged pre-approval row is not reused');
  eqBig(await spent(gScope), '0', 'refused forged consumptions reserved nothing');
  // Restore the genuine proof: the approval still works.
  await prisma.signerAuthorization.update({ where: { id: tokenTamper.authorizationId }, data: { approvalSignature: tamperApproval.signature, approvalIssuedAt: tamperApproval.issuedAt, approvalExpiresAt: tamperApproval.expiresAt, approvalNonce: tamperApproval.nonce ?? null } });
  await consumeAuthorizationAndReserve(tokenTamper.authorizationId, corrBig, payloadBig);
  eqBig(await spent(gScope), '0.5', 'verified approval reserved after proof restored');
  await releaseDailySpend('ETH', 'seller', parseDecimalToBigInt('0.5'), day);
  // Clean up the forged row so the completed-replay section starts from a clean table.
  await prisma.signerAuthorization.delete({ where: { id: forgedBigRow.id } });

  // completed-broadcast replay: authorize works even when caps would refuse
  const claim = await claimBroadcast(corrBig, payloadBig);
  assert(claim.kind === 'claimed', 'claimBroadcast fresh claim');
  assert(payloadHash(payloadBig) === payloadHash({ ...payloadBig }), 'idempotency payload hash is deterministic');
  await completeBroadcast(corrBig, '0x' + 'a'.repeat(64));
  setPolicyEnv({ SIGNER_AUTO_APPROVE_ETH: '0.0001', SIGNER_DAILY_MAX_ETH: '0.0001', SIGNER_DAILY_USER_MAX_ETH: '0.0001', SIGNER_AUTH_TTL_SEC: '60' });
  const replay = await createAuthorization(corrBig, payloadBig);
  assert(!!replay.authorizationId, 'completed replay authorization issued without approval/caps');

  console.log('ALL SIGNER AUTHZ CHECKS PASSED (' + passed + ' assertions)');
}

main()
  .catch((e) => { console.error('FAILED:', e?.stack || e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
