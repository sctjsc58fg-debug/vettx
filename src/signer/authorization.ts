/**
 * Signer-side transaction authorization, approval signatures and daily spend
 * limits. This is deliberately enforced in the signer process, not the API:
 * a compromised API can ask for arbitrary sends, but the signer only
 * authorizes a send that
 *   1) matches an actual pending business record (withdrawal, escrow release,
 *      platform fee, pool sweep or pool payout) field-for-field,
 *   2) fits per-send, per-user-daily and global-daily caps tracked in the
 *      signer's own Postgres tables (SignerDailySpend), and
 *   3) above the auto-approve threshold carries an Ed25519 approval
 *      signature from a key held OUTSIDE the API (SIGNER_APPROVER_PUBLIC_KEYS).
 * The signer then issues a short-lived, single-use SignerAuthorization bound
 * to the exact payload hash; /v1/sign-and-broadcast requires that token and
 * reserves the daily spend before any signing/broadcast.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { PrismaClient, Prisma, Network, AssetCode } from '@prisma/client';
import { parseDecimalToBigInt, bigintToDecimalString, poolNetworkFeeFor } from '../utils/money.js';
import { deriveKeys, isValidAddressForNetwork } from '../utils/address.js';
import { normalizeTronAddressLocal } from './chains.js';
import { payloadHash as broadcastPayloadHash } from './idempotency.js';

const prisma = new PrismaClient({ log: ['error'] });
const POOL_OWNER_ID = '__pool__';

export interface SendPayload {
  fromUserId: string;
  network: Network;
  asset: string;
  amount: string;
  toAddress: string;
  fromIndex: number;
}

export interface ApprovalInput {
  keyId: string;
  signature: string;
  issuedAt: number;
  expiresAt: number;
  nonce?: string;
}

// Built-in defaults. Operators should tighten these via env; every one can be
// overridden per asset (SIGNER_AUTO_APPROVE_<ASSET>, SIGNER_DAILY_MAX_<ASSET>,
// SIGNER_DAILY_USER_MAX_<ASSET>) or globally with *_DEFAULT.
export const DEFAULT_AUTO_APPROVE: Record<string, string> = {
  BTC: '0.01', ETH: '0.1', BNB: '0.1', SOL: '1', TRX: '1000', XRP: '1000', XMR: '1',
};
export const DEFAULT_DAILY_GLOBAL: Record<string, string> = {
  BTC: '0.05', ETH: '1', BNB: '1', SOL: '10', TRX: '5000', XRP: '5000', XMR: '5',
};
export const DEFAULT_DAILY_USER: Record<string, string> = {
  BTC: '0.02', ETH: '0.5', BNB: '0.5', SOL: '5', TRX: '2000', XRP: '2000', XMR: '2',
};

function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function amountEnv(envLike: Record<string, string | undefined>, key: string, fallbackKey: string, defaults: Record<string, string>, asset: string): bigint {
  // Empty string (e.g. compose passing an unset var as "") counts as unset,
  // otherwise it would parse-fail and fail closed to 0 approvals/limits.
  const raw = envLike[key] || envLike[fallbackKey] || defaults[asset] || '0';
  try {
    const v = parseDecimalToBigInt(String(raw));
    return v > 0n ? v : 0n;
  } catch {
    return 0n; // fail closed: invalid config approves/spends nothing
  }
}

export function autoApproveFor(asset: string, envLike: Record<string, string | undefined> = process.env): bigint {
  return amountEnv(envLike, 'SIGNER_AUTO_APPROVE_' + asset, 'SIGNER_AUTO_APPROVE_DEFAULT', DEFAULT_AUTO_APPROVE, asset);
}
export function dailyGlobalLimitFor(asset: string, envLike: Record<string, string | undefined> = process.env): bigint {
  return amountEnv(envLike, 'SIGNER_DAILY_MAX_' + asset, 'SIGNER_DAILY_MAX_DEFAULT', DEFAULT_DAILY_GLOBAL, asset);
}
export function dailyUserLimitFor(asset: string, envLike: Record<string, string | undefined> = process.env): bigint {
  return amountEnv(envLike, 'SIGNER_DAILY_USER_MAX_' + asset, 'SIGNER_DAILY_USER_MAX_DEFAULT', DEFAULT_DAILY_USER, asset);
}

export function authPayloadHash(correlationId: string, p: SendPayload): string {
  return createHash('sha256')
    .update([correlationId, p.fromUserId, p.network, p.asset, p.amount, p.toAddress, String(p.fromIndex)].join('|'))
    .digest('hex');
}

export function approvalMessage(correlationId: string, p: SendPayload, approval: Pick<ApprovalInput, 'issuedAt' | 'expiresAt' | 'nonce'>): string {
  return JSON.stringify({
    v: 1,
    correlationId,
    fromUserId: p.fromUserId,
    network: p.network,
    asset: p.asset,
    amount: p.amount,
    toAddress: p.toAddress,
    fromIndex: p.fromIndex,
    issuedAt: approval.issuedAt,
    expiresAt: approval.expiresAt,
    nonce: approval.nonce ?? '',
  });
}

function loadApproverKeys(envLike: Record<string, string | undefined>): Record<string, string> {
  const raw = envLike.SIGNER_APPROVER_PUBLIC_KEYS || '';
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    return out;
  } catch {
    return {};
  }
}

/** Validate SIGNER_APPROVER_PUBLIC_KEYS at signer startup (fail closed). */
export function validateApproverKeysConfig(envLike: Record<string, string | undefined> = process.env): string[] {
  const raw = envLike.SIGNER_APPROVER_PUBLIC_KEYS || '';
  if (!raw.trim()) return [];
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return ['SIGNER_APPROVER_PUBLIC_KEYS is not valid JSON']; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ['SIGNER_APPROVER_PUBLIC_KEYS must be a JSON object mapping keyId -> public key'];
  const errors: string[] = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string' || !v.trim()) { errors.push('approver key ' + k + ' must be a non-empty string'); continue; }
    try {
      const pub: any = parsePublicKey(v.trim());
      if (pub.asymmetricKeyType !== 'ed25519') errors.push('approver key ' + k + ' must be Ed25519');
    } catch { errors.push('approver key ' + k + ' could not be parsed'); }
  }
  return errors;
}

function parsePublicKey(value: string) {
  if (value.includes('BEGIN PUBLIC KEY')) return createPublicKey(value);
  const buf = Buffer.from(value, 'base64');
  if (buf.length === 32) {
    // Raw Ed25519 public key -> SPKI DER wrapper.
    return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), buf]), format: 'der', type: 'spki' });
  }
  return createPublicKey({ key: buf, format: 'der', type: 'spki' });
}

/** Verify an out-of-band Ed25519 approval over the exact send payload. */
export function verifyApproval(correlationId: string, p: SendPayload, approval: ApprovalInput, envLike: Record<string, string | undefined> = process.env): { keyId: string } {
  const keys = loadApproverKeys(envLike);
  const keyValue = keys[approval.keyId];
  if (!keyValue) throw fail('APPROVAL_INVALID', 'No configured approver key for keyId ' + JSON.stringify(approval.keyId));
  const nowSec = Math.floor(Date.now() / 1000);
  const maxTtl = Number(envLike.SIGNER_APPROVAL_MAX_TTL_SEC || 300);
  if (!Number.isInteger(approval.issuedAt) || !Number.isInteger(approval.expiresAt)) throw fail('APPROVAL_INVALID', 'Approval issuedAt/expiresAt must be integer unix seconds');
  if (approval.issuedAt > nowSec + 60) throw fail('APPROVAL_INVALID', 'Approval issuedAt is in the future');
  if (approval.expiresAt <= nowSec) throw fail('APPROVAL_EXPIRED', 'Approval signature has expired');
  if (approval.expiresAt <= approval.issuedAt || approval.expiresAt - approval.issuedAt > maxTtl) throw fail('APPROVAL_INVALID', 'Approval validity window exceeds SIGNER_APPROVAL_MAX_TTL_SEC (' + maxTtl + 's)');
  let pub;
  try { pub = parsePublicKey(keyValue); } catch { throw fail('APPROVAL_INVALID', 'Configured approver public key is invalid'); }
  if ((pub as any).asymmetricKeyType !== 'ed25519') throw fail('APPROVAL_INVALID', 'Approver key must be Ed25519');
  const sig = Buffer.from(String(approval.signature || ''), 'base64');
  let ok = false;
  try { ok = cryptoVerify(null, Buffer.from(approvalMessage(correlationId, p, approval), 'utf8'), pub, sig); } catch { ok = false; }
  if (!ok) throw fail('APPROVAL_INVALID', 'Approval signature does not match this transaction');
  return { keyId: approval.keyId };
}

function addrEq(network: Network, a: unknown, b: unknown): boolean {
  const x = String(a ?? ''); const y = String(b ?? '');
  if (network === Network.TRON) { try { return normalizeTronAddressLocal(x) === normalizeTronAddressLocal(y); } catch { return x === y; } }
  if (network === Network.ETHEREUM || network === Network.SEPOLIA || network === Network.BSC) return x.toLowerCase() === y.toLowerCase();
  return x === y;
}
function amtEq(a: unknown, b: unknown): boolean {
  try { return parseDecimalToBigInt(String(a)) === parseDecimalToBigInt(String(b)); } catch { return false; }
}

function platformFeeWallet(network: Network, envLike: Record<string, string | undefined>): string | null {
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(envLike.PLATFORM_FEE_ADDRESSES_JSON || '{}'); } catch { return null; }
  const v = parsed[network];
  if (typeof v !== 'string' || !v) return null;
  // Native-pair check (same rule as the API's fee config).
  if (!isValidAddressForNetwork(network, v)) return null;
  return v;
}

/**
 * Bind a send to the real business record named by its correlationId. Every
 * send the platform makes uses one of these stable prefixes; any other
 * correlationId (or a send whose fields/destination/amount drift from the
 * record) is refused BEFORE an authorization token is issued.
 */
export async function verifySendRecord(p: SendPayload, correlationId: string, envLike: Record<string, string | undefined> = process.env): Promise<void> {
  const deny = (why: string): never => { throw fail('TX_NOT_AUTHORIZED', 'Send refused by signer transaction authorization: ' + why); };
  let id: string;
  if (correlationId.startsWith('withdrawal_')) {
    id = correlationId.slice('withdrawal_'.length);
    if (!id) deny('missing withdrawal id');
    const w: any = await prisma.withdrawal.findUnique({ where: { id } }).catch(() => null);
    if (!w) deny('withdrawal record not found');
    if (w.mixed) deny('mixed withdrawals exit through the pool payout path, not a direct withdrawal send');
    if (w.userId !== p.fromUserId) deny('withdrawal owner mismatch');
    if (w.network !== p.network || w.asset !== p.asset) deny('withdrawal network/asset mismatch');
    if (!amtEq(w.amount, p.amount)) deny('withdrawal amount mismatch');
    if (!addrEq(p.network, w.toAddress, p.toAddress)) deny('withdrawal destination mismatch');
    if (!['PENDING', 'BROADCAST', 'CONFIRMED'].includes(String(w.status))) deny('withdrawal status ' + w.status + ' is not sendable');
    if (w.status === 'CONFIRMED' && w.txHash == null) deny('confirmed withdrawal has no txHash');
    return;
  }
  if (correlationId.startsWith('order_release_')) {
    id = correlationId.slice('order_release_'.length);
    if (!id) deny('missing order id');
    const o: any = await prisma.order.findUnique({ where: { id } }).catch(() => null);
    if (!o) deny('order record not found');
    if (o.sellerId !== p.fromUserId) deny('release sender is not the order seller');
    if (o.escrowNetwork !== p.network || o.escrowAsset !== p.asset) deny('release network/asset mismatch');
    if (!o.buyerPayoutAddress || !addrEq(p.network, o.buyerPayoutAddress, p.toAddress)) deny('release destination is not the order buyer payout address');
    if (!['RELEASED', 'COMPLETED', 'DISPUTED'].includes(String(o.status))) deny('order status ' + o.status + ' is not release-sendable');
    const amt = parseDecimalToBigInt(p.amount);
    const locked = o.lockedAmount != null ? parseDecimalToBigInt(String(o.lockedAmount)) : 0n;
    if (amt <= 0n || locked <= 0n || amt > locked) deny('release amount exceeds the locked escrow');
    return;
  }
  if (correlationId.startsWith('order_fee_')) {
    id = correlationId.slice('order_fee_'.length);
    if (!id) deny('missing order id');
    const o: any = await prisma.order.findUnique({ where: { id } }).catch(() => null);
    if (!o) deny('order record not found');
    if (o.sellerId !== p.fromUserId) deny('fee sender is not the order seller');
    if (o.escrowNetwork !== p.network || o.escrowAsset !== p.asset) deny('fee network/asset mismatch');
    if (!['RELEASED', 'COMPLETED', 'DISPUTED'].includes(String(o.status))) deny('order status ' + o.status + ' is not fee-sendable');
    const feeWallet = platformFeeWallet(p.network, envLike);
    if (!feeWallet || !addrEq(p.network, feeWallet, p.toAddress)) deny('fee destination is not the configured platform fee wallet');
    const amt = parseDecimalToBigInt(p.amount);
    const locked = o.lockedAmount != null ? parseDecimalToBigInt(String(o.lockedAmount)) : 0n;
    const maxFee = (locked * 200n) / 10000n; // hard 2% cap (see money.ts platformFeeTierBps)
    if (amt <= 0n || locked <= 0n || amt > maxFee) deny('fee amount exceeds the 2% platform fee ceiling');
    return;
  }
  if (correlationId.startsWith('pool_sweep_')) {
    id = correlationId.slice('pool_sweep_'.length);
    if (!id) deny('missing pool note id');
    const n: any = await prisma.poolNote.findUnique({ where: { id } }).catch(() => null);
    if (!n) deny('pool note record not found');
    if (p.fromUserId === POOL_OWNER_ID) deny('pool sweep must originate from the note owner, not the pool hot wallet');
    if (n.userId !== p.fromUserId) deny('pool note owner mismatch');
    if (n.network !== p.network || n.asset !== p.asset) deny('pool note network/asset mismatch');
    if (!['SWEEPING', 'UNSPENT'].includes(String(n.status))) deny('pool note status ' + n.status + ' is not sweep-sendable');
    // Destination MUST be the derived shared pool hot-wallet address.
    const master = envLike.WALLET_MASTER_SECRET || '';
    if (!master) deny('signer master secret missing; cannot verify pool address');
    const btcHrp = (envLike.BTC_NETWORK || 'mainnet') === 'mainnet' ? 'bc' : (envLike.BTC_NETWORK || '') === 'regtest' ? 'bcrt' : 'tb';
    let poolAddr = '';
    try {
      const keys = deriveKeys(master, envLike.WALLET_MNEMONIC || undefined, POOL_OWNER_ID, p.network, p.asset as AssetCode, 0, btcHrp);
      poolAddr = keys.address;
    } catch { deny('could not derive pool address'); }
    if (!addrEq(p.network, poolAddr, p.toAddress)) deny('pool sweep destination is not the shared pool hot wallet');
    // Amount must equal the original user debit (denomination + fee), or
    // denomination + current fee when no debit row exists.
    const denom = parseDecimalToBigInt(String(n.denomination));
    let expected = denom + poolNetworkFeeFor(p.asset, envLike);
    const row: any = await prisma.escrowLedgerEntry.findFirst({
      where: { userId: n.userId, account: 'user:' + n.userId + ':available', txRef: n.id, entryType: 'WITHDRAWAL' },
      orderBy: { createdAt: 'asc' }, select: { amount: true },
    }).catch(() => null);
    if (row) {
      try { const v = parseDecimalToBigInt(String(row.amount)); if (v >= denom) expected = v; } catch { /* fall back */ }
    }
    if (!amtEq(bigintToDecimalString(expected), p.amount)) deny('pool sweep amount does not match the funded note amount');
    return;
  }
  if (correlationId.startsWith('pool_')) {
    id = correlationId.slice('pool_'.length);
    if (!id) deny('missing pool payout id');
    const payout: any = await prisma.poolPayout.findUnique({ where: { id } }).catch(() => null);
    if (!payout) deny('pool payout record not found');
    if (p.fromUserId !== POOL_OWNER_ID) deny('pool payout must originate from the shared pool hot wallet');
    if (payout.network !== p.network || payout.asset !== p.asset) deny('pool payout network/asset mismatch');
    if (!addrEq(p.network, payout.toAddress, p.toAddress)) deny('pool payout destination mismatch');
    if (!amtEq(payout.denomination, p.amount)) deny('pool payout must send the full fixed denomination');
    if (!['QUEUED', 'BROADCAST', 'CONFIRMED'].includes(String(payout.status))) deny('pool payout status ' + payout.status + ' is not sendable');
    return;
  }
  deny('unrecognized correlationId');
}

function scopeGlobal(asset: string, day: string): string { return 'global:' + asset + ':' + day; }
function scopeUser(asset: string, day: string, userId: string): string { return 'user:' + asset + ':' + day + ':' + userId; }

async function readSpent(tx: any, scope: string): Promise<bigint> {
  const row = await tx.signerDailySpend.findUnique({ where: { scope } });
  if (!row) return 0n;
  try { return parseDecimalToBigInt(String(row.spent)); } catch { return 0n; }
}

async function reserveInTx(tx: any, p: SendPayload, day: string, amountBig: bigint): Promise<void> {
  const asset = p.asset;
  const gLimit = dailyGlobalLimitFor(asset);
  const uLimit = dailyUserLimitFor(asset);
  const gScope = scopeGlobal(asset, day);
  const uScope = scopeUser(asset, day, p.fromUserId);
  const gSpent = await readSpent(tx, gScope);
  if (gLimit <= 0n || gSpent + amountBig > gLimit) {
    throw fail('DAILY_LIMIT_EXCEEDED', 'Signer daily limit exceeded for ' + asset + ': global daily cap ' + bigintToDecimalString(gLimit) + ' ' + asset + ' (already ' + bigintToDecimalString(gSpent) + ', requested ' + p.amount + ')');
  }
  const uSpent = await readSpent(tx, uScope);
  if (uLimit <= 0n || uSpent + amountBig > uLimit) {
    throw fail('DAILY_LIMIT_EXCEEDED', 'Signer daily limit exceeded for ' + asset + ': per-user daily cap ' + bigintToDecimalString(uLimit) + ' ' + asset + ' (already ' + bigintToDecimalString(uSpent) + ', requested ' + p.amount + ')');
  }
  const gNext = bigintToDecimalString(gSpent + amountBig);
  const uNext = bigintToDecimalString(uSpent + amountBig);
  await tx.signerDailySpend.upsert({
    where: { scope: gScope },
    create: { scope: gScope, asset: asset as AssetCode, day, userId: null, spent: new Prisma.Decimal(gNext) },
    update: { spent: new Prisma.Decimal(gNext) },
  });
  await tx.signerDailySpend.upsert({
    where: { scope: uScope },
    create: { scope: uScope, asset: asset as AssetCode, day, userId: p.fromUserId, spent: new Prisma.Decimal(uNext) },
    update: { spent: new Prisma.Decimal(uNext) },
  });
}

async function serializableRetry<T>(fn: (tx: any) => Promise<T>, attempts = 5): Promise<T> {
  let last: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await prisma.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (e: any) {
      last = e;
      if (e?.code === 'P2034') continue; // serialization conflict -> retry
      throw e;
    }
  }
  throw last;
}

/** Non-reserving pre-check used by the authorize step (fail fast). */
export async function checkDailyLimits(p: SendPayload, at: Date = new Date()): Promise<void> {
  const day = utcDay(at);
  const amountBig = parseDecimalToBigInt(p.amount);
  const gLimit = dailyGlobalLimitFor(p.asset);
  const uLimit = dailyUserLimitFor(p.asset);
  const gSpent = await readSpent(prisma, scopeGlobal(p.asset, day));
  if (gLimit <= 0n || gSpent + amountBig > gLimit) {
    throw fail('DAILY_LIMIT_EXCEEDED', 'Signer daily limit exceeded for ' + p.asset + ': global daily cap ' + bigintToDecimalString(gLimit) + ' ' + p.asset + ' (already ' + bigintToDecimalString(gSpent) + ', requested ' + p.amount + ')');
  }
  const uSpent = await readSpent(prisma, scopeUser(p.asset, day, p.fromUserId));
  if (uLimit <= 0n || uSpent + amountBig > uLimit) {
    throw fail('DAILY_LIMIT_EXCEEDED', 'Signer daily limit exceeded for ' + p.asset + ': per-user daily cap ' + bigintToDecimalString(uLimit) + ' ' + p.asset + ' (already ' + bigintToDecimalString(uSpent) + ', requested ' + p.amount + ')');
  }
}

/** Issue a short-lived single-use authorization token bound to this exact payload. */
export async function createAuthorization(correlationId: string, p: SendPayload, approval?: ApprovalInput | null): Promise<{ authorizationId: string; expiresAt: string }> {
  const hash = authPayloadHash(correlationId, p);
  const amountBig = parseDecimalToBigInt(p.amount);
  if (amountBig <= 0n) throw fail('INVALID_AMOUNT', 'Send amount must be positive');
  const ttlSecRaw = Number(process.env.SIGNER_AUTH_TTL_SEC || 60);
  const ttlSec = Number.isFinite(ttlSecRaw) && ttlSecRaw >= 10 && ttlSecRaw <= 600 ? Math.floor(ttlSecRaw) : 60;
  // Idempotent replay: if this exact correlationId+payload already broadcast
  // successfully, issue a token without re-checking caps/approval. The sign
  // endpoint returns the recorded txHash before consuming it, so nothing new
  // can be sent; a retry of a completed send must keep returning its txHash
  // instead of tripping daily caps that the completed send itself consumed.
  const existing: any = await prisma.signerBroadcast.findUnique({ where: { correlationId } }).catch(() => null);
  if (existing && existing.status === 'COMPLETED' && existing.txHash && existing.payloadHash === broadcastPayloadHash(p)) {
    const replayExp = new Date(Date.now() + ttlSec * 1000);
    const replayRow = await prisma.signerAuthorization.create({
      data: {
        correlationId, payloadHash: hash, fromUserId: p.fromUserId, network: p.network, asset: p.asset as AssetCode,
        amount: new Prisma.Decimal(bigintToDecimalString(amountBig)), toAddress: p.toAddress, fromIndex: p.fromIndex,
        approvalKeyId: null, expiresAt: replayExp,
      },
    });
    return { authorizationId: replayRow.id, expiresAt: replayExp.toISOString() };
  }
  await verifySendRecord(p, correlationId);
  const auto = autoApproveFor(p.asset);
  let approvalKeyId: string | null = null;
  if (approval) {
    approvalKeyId = verifyApproval(correlationId, p, approval).keyId;
  } else if (amountBig > auto) {
    // Operator pre-approval handoff: the out-of-band approver script calls
    // /v1/authorize-send directly with the Ed25519 approval, creating an
    // AUTHORIZED row bound to this exact correlationId + payload hash. The
    // API's own authorize call (no approval key) may reuse that unexpired
    // token; it can never be used for a different send.
    const pre: any = await prisma.signerAuthorization.findFirst({
      where: { correlationId, payloadHash: hash, status: 'AUTHORIZED', approvalKeyId: { not: null }, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    }).catch(() => null);
    if (pre) {
      await checkDailyLimits(p);
      return { authorizationId: pre.id, expiresAt: pre.expiresAt.toISOString() };
    }
    throw fail('APPROVAL_REQUIRED', 'Send of ' + p.amount + ' ' + p.asset + ' exceeds the signer auto-approve limit (' + bigintToDecimalString(auto) + ' ' + p.asset + '); an Ed25519 approval signature from an authorized approver (SIGNER_APPROVER_PUBLIC_KEYS) is required');
  }
  await checkDailyLimits(p);
  const expiresAt = new Date(Date.now() + ttlSec * 1000);
  const row = await prisma.signerAuthorization.create({
    data: {
      correlationId,
      payloadHash: authPayloadHash(correlationId, p),
      fromUserId: p.fromUserId,
      network: p.network,
      asset: p.asset as AssetCode,
      amount: new Prisma.Decimal(bigintToDecimalString(amountBig)),
      toAddress: p.toAddress,
      fromIndex: p.fromIndex,
      approvalKeyId,
      expiresAt,
    },
  });
  return { authorizationId: row.id, expiresAt: expiresAt.toISOString() };
}

/**
 * Atomically consume an authorization token AND reserve daily spend for this
 * send. Returns the reserved day/amount so a definite pre-broadcast failure
 * can refund exactly this reservation. Throws coded errors on mismatch/limits.
 */
export async function consumeAuthorizationAndReserve(authorizationId: string, correlationId: string, p: SendPayload): Promise<{ day: string; amountBig: bigint }> {
  // Re-check the underlying business record at consumption time (it may have
  // changed since the token was issued) before any spend is reserved.
  await verifySendRecord(p, correlationId);
  const hash = authPayloadHash(correlationId, p);
  const amountBig = parseDecimalToBigInt(p.amount);
  return serializableRetry(async (tx: any) => {
    const auth: any = await tx.signerAuthorization.findUnique({ where: { id: authorizationId } });
    if (!auth) throw fail('AUTHORIZATION_REQUIRED', 'Unknown or missing signer transaction authorization; call /v1/authorize-send first');
    if (auth.status !== 'AUTHORIZED') throw fail('AUTHORIZATION_USED', 'Signer transaction authorization is no longer valid (status=' + auth.status + ')');
    if (auth.correlationId !== correlationId || auth.payloadHash !== hash) throw fail('AUTHORIZATION_PAYLOAD_MISMATCH', 'Signer transaction authorization is bound to a different send');
    const now = new Date();
    if (auth.expiresAt.getTime() <= now.getTime()) throw fail('AUTHORIZATION_EXPIRED', 'Signer transaction authorization has expired; request a new one');
    const consumed = await tx.signerAuthorization.updateMany({
      where: { id: authorizationId, status: 'AUTHORIZED', expiresAt: { gt: now } },
      data: { status: 'CONSUMED', consumedAt: now },
    });
    if (consumed.count !== 1) throw fail('AUTHORIZATION_USED', 'Signer transaction authorization was already consumed');
    const day = utcDay(now);
    await reserveInTx(tx, p, day, amountBig);
    return { day, amountBig };
  });
}

/** Refund a reservation only when the signer positively proved nothing was sent. */
export async function releaseDailySpend(asset: string, userId: string, amountBig: bigint, day: string): Promise<void> {
  if (amountBig <= 0n) return;
  await serializableRetry(async (tx: any) => {
    for (const scope of [scopeGlobal(asset, day), scopeUser(asset, day, userId)]) {
      const row: any = await tx.signerDailySpend.findUnique({ where: { scope } });
      if (!row) continue;
      let cur = 0n;
      try { cur = parseDecimalToBigInt(String(row.spent)); } catch { cur = 0n; }
      const next = cur > amountBig ? cur - amountBig : 0n;
      await tx.signerDailySpend.update({ where: { scope }, data: { spent: new Prisma.Decimal(bigintToDecimalString(next)) } });
    }
  });
}
