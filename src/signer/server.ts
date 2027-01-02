/**
 * Signer process entrypoint â€” same repo, separate process:
 *   npm run signer          # tsx src/signer/server.ts
 *   npm run signer:dev      # watch mode
 *   npm run start:signer    # node dist/signer/server.js (after build)
 *
 * Holds WALLET_MASTER_SECRET; API talks over HTTPS with mTLS (SIGNER_URL)
 * when SIGNER_TLS_ENABLED=true. Bind to private network only (compose: no
 * published ports).
 */
import 'dotenv/config';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { Network, AssetCode } from '@prisma/client';
import { deriveKeys, isValidAddressForNetwork } from '../utils/address.js';
import { isNativePair, signAndBroadcast } from './chains.js';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { claimBroadcast, completeBroadcast, failBroadcast, isDefiniteNoBroadcastCode, resolveUnknownAsNotSent, recordSignedBroadcast, lookupBroadcast } from './idempotency.js';
import { parseDecimalToBigInt } from '../utils/money.js';
import { createAuthorization, consumeAuthorizationAndReserve, releaseDailySpend, validateApproverKeysConfig, xmrPoolAddress } from './authorization.js';
import { senderQueue, senderKey } from './senderQueue.js';

// Minimal env for signer process (does not load full API env schema)
const PORT = Number(process.env.SIGNER_PORT || process.env.PORT || 8081);
const HOST = process.env.SIGNER_HOST || '0.0.0.0';
const SHARED = process.env.SIGNER_SHARED_SECRET || '';
const MASTER = process.env.WALLET_MASTER_SECRET || '';
const MNEMONIC = process.env.WALLET_MNEMONIC || undefined;
const BTC_NETWORK = (process.env.BTC_NETWORK || 'testnet') as 'mainnet' | 'testnet' | 'regtest';
const NODE_ENV = process.env.NODE_ENV || 'development';

if (!MASTER || MASTER.length < 32) {
  console.error('Signer requires WALLET_MASTER_SECRET (>=32 chars)');
  process.exit(1);
}
if (NODE_ENV === 'production' && MASTER.length < 64) {
  console.error('WALLET_MASTER_SECRET must be >=64 chars in production');
  process.exit(1);
}
if (!SHARED || SHARED.length < 32) {
  console.error('Signer requires SIGNER_SHARED_SECRET (>=32 chars)');
  process.exit(1);
}

// Patch process.env so existing chain helpers that read env module still work
// when chains.ts imports config/env.js â€” load full env only if DATABASE_URL present.
let envModule: typeof import('../config/env.js') | null = null;
try {
  if (process.env.DATABASE_URL && process.env.JWT_ACCESS_SECRET) {
    envModule = await import('../config/env.js');
  }
} catch (e: any) {
  console.warn('Full env load skipped (signer uses process.env for RPCs):', String(e?.message || e).slice(0, 120));
}

// --- mTLS (API/worker <-> signer) -------------------------------------------
// SIGNER_TLS_ENABLED=true makes the signer HTTPS-only and requires a client
// certificate signed by SIGNER_TLS_CA_FILE (mutual TLS). Startup fails closed
// if enabled but the cert/key/CA files are missing or unreadable.
const TLS_ENABLED = String(process.env.SIGNER_TLS_ENABLED || '').toLowerCase() === 'true';
const TLS_CLIENT_CERT_REQUIRED = String(process.env.SIGNER_TLS_CLIENT_CERT_REQUIRED ?? 'true').toLowerCase() !== 'false';
let tlsOptions: { key: Buffer; cert: Buffer; ca: Buffer; requestCert: boolean; rejectUnauthorized: boolean } | undefined;
if (TLS_ENABLED) {
  const certFile = process.env.SIGNER_TLS_CERT_FILE || '';
  const keyFile = process.env.SIGNER_TLS_KEY_FILE || '';
  const caFile = process.env.SIGNER_TLS_CA_FILE || '';
  const missing: string[] = [];
  if (!certFile) missing.push('SIGNER_TLS_CERT_FILE');
  if (!keyFile) missing.push('SIGNER_TLS_KEY_FILE');
  if (!caFile) missing.push('SIGNER_TLS_CA_FILE');
  if (missing.length) {
    console.error('SIGNER_TLS_ENABLED=true requires ' + missing.join(', '));
    process.exit(1);
  }
  for (const [name, file] of [['SIGNER_TLS_CERT_FILE', certFile], ['SIGNER_TLS_KEY_FILE', keyFile], ['SIGNER_TLS_CA_FILE', caFile]] as const) {
    if (!existsSync(file)) {
      console.error(name + ' not found: ' + file);
      process.exit(1);
    }
  }
  try {
    tlsOptions = {
      key: readFileSync(keyFile),
      cert: readFileSync(certFile),
      ca: readFileSync(caFile),
      requestCert: TLS_CLIENT_CERT_REQUIRED,
      rejectUnauthorized: TLS_CLIENT_CERT_REQUIRED,
    };
  } catch (e: any) {
    console.error('Failed to load signer TLS material: ' + String(e?.message || e));
    process.exit(1);
  }
}

// Approver public keys are policy config: reject malformed JSON / non-Ed25519
// keys at startup rather than silently treating every approval as invalid.
const approverKeyErrors = validateApproverKeysConfig(process.env);
if (approverKeyErrors.length) {
  console.error(['Invalid signer approval key configuration:', ...approverKeyErrors.map((m) => '  - ' + m)].join('\n'));
  process.exit(1);
}

const app = Fastify({
  logger: { level: NODE_ENV === 'production' ? 'info' : 'debug' },
  bodyLimit: 65_536,
  ...(tlsOptions ? { https: tlsOptions as any } : {}),
});

// Per-endpoint rate limits. A single global bucket (previously 30/min for the
// whole platform) throttled address derivation and broadcast lookups alongside
// signing, so normal API/worker traffic exhausted it. The plugin is registered
// without a global hook; each route below sets its own bucket (keyed by caller
// IP, i.e. per API/worker replica) with a raised, env-overridable ceiling.
// /health stays unlimited so container probes never consume quota.
const RATE_WINDOW = process.env.SIGNER_RATE_LIMIT_WINDOW || '1 minute';
function envRateMax(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}
function rateLimitFor(maxEnv: string, defaultMax: number) {
  return { config: { rateLimit: { max: envRateMax(maxEnv, defaultMax), timeWindow: RATE_WINDOW } } };
}
await app.register(rateLimit, { global: false });

// Constant-time token check: '===' leaks the secret byte-by-byte via timing.
function tokenMatches(candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(SHARED);
  return a.length === b.length && timingSafeEqual(a, b);
}

app.addHook('onRequest', async (req, reply) => {
  // Optional loopback/private-network allowlist (F4): SIGNER_ALLOWED_IPS=comma-separated IPs; unset = allow any (compose network). Health stays token-free for probes.
  const allowedIps=(process.env.SIGNER_ALLOWED_IPS||'').split(',').map(s=>s.trim()).filter(Boolean);
  if (allowedIps.length && !allowedIps.includes(req.ip)) return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Signer access restricted' } });
  if (req.url === '/health') return;
  if (!tokenMatches(req.headers['x-signer-token'])) {
    return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Invalid or missing X-Signer-Token' } });
  }
});

app.get('/health', { config: { rateLimit: false } }, async () => ({
  status: 'ok',
  networks: ['SEPOLIA', 'ETHEREUM', 'BSC', 'SOLANA', 'SOLANA_DEVNET', 'BITCOIN', 'TRON', 'XRP', 'MONERO'],
  assets: ['ETH', 'BNB', 'SOL', 'BTC', 'TRX', 'XRP', 'XMR'],
  signerEnabled: true,
  transactionAuthorization: { enabled: true, approvalSignatures: 'ed25519', dailyLimits: true },
  tls: { enabled: TLS_ENABLED, clientCertRequired: TLS_ENABLED ? TLS_CLIENT_CERT_REQUIRED : false },
}));

const deriveSchema = z.object({
  userId: z.string().min(1),
  network: z.nativeEnum(Network),
  asset: z.nativeEnum(AssetCode),
  index: z.number().int().min(0).max(1_000_000).default(0),
});

function btcHrp(): string {
  return BTC_NETWORK === 'mainnet' ? 'bc' : BTC_NETWORK === 'regtest' ? 'bcrt' : 'tb';
}

app.post('/v1/derive-address', rateLimitFor('SIGNER_RATE_LIMIT_DERIVE_MAX', 600), async (req, reply) => {
  const parsed = deriveSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: { code: 'INVALID_ADDRESS', message: parsed.error.message } });
  }
  const { userId, network, asset, index } = parsed.data;
  try {
    // MONERO: deriveKeys returns only a placeholder ('XMR_DERIVE_VIA_WALLET_RPC:...');
    // real addresses live in monero-wallet-rpc. The pool subaddress is index 0.
    if (network === Network.MONERO) {
      const address = await xmrPoolAddress(process.env);
      if (!address) throw new Error('XMR wallet RPC returned no pool address');
      return { address, network, asset, index };
    }
    const keys = deriveKeys(MASTER, MNEMONIC, userId, network, asset, index, btcHrp());
    return { address: keys.address, network, asset, index };
  } catch (e: any) {
    req.log.error({ err: String(e?.message || e) }, 'derive failed');
    return reply.status(500).send({ error: { code: 'BROADCAST_FAILED', message: 'Address derivation failed' } });
  }
});

const approvalSchema = z.object({
  keyId: z.string().min(1).max(200),
  signature: z.string().min(1).max(1024),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
  nonce: z.string().max(200).optional(),
});

const authorizeSchema = z.object({
  correlationId: z.string().min(1).max(256),
  fromUserId: z.string().min(1),
  network: z.nativeEnum(Network),
  asset: z.nativeEnum(AssetCode),
  amount: z.string().min(1),
  toAddress: z.string().min(1),
  fromIndex: z.number().int().min(0).max(1_000_000).default(0),
  approval: approvalSchema.nullish(),
});

/**
 * Step 1 of a send: the signer independently authorizes the transaction.
 * Checks, in the signer process (never trusting the API's word alone):
 *   - the send matches a real pending business record (correlationId prefix),
 *   - the per-send ceiling,
 *   - the Ed25519 approval signature when above the auto-approve amount,
 *   - the per-user and global daily caps (advisory here; atomically reserved
 *     at sign-and-broadcast time).
 * Returns a short-lived single-use authorizationId bound to the exact payload.
 */
app.post('/v1/authorize-send', rateLimitFor('SIGNER_RATE_LIMIT_AUTHORIZE_MAX', 300), async (req, reply) => {
  const parsed = authorizeSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: { code: 'INVALID_ADDRESS', message: parsed.error.message } });
  }
  const body = parsed.data;
  const payload = {
    fromUserId: body.fromUserId,
    network: body.network,
    asset: body.asset,
    amount: body.amount,
    toAddress: body.toAddress,
    fromIndex: body.fromIndex,
  };
  if (!isNativePair(body.network, body.asset)) {
    return reply.status(400).send({
      error: {
        code: 'UNSUPPORTED',
        message: `Only native currency is supported for ${body.network}; got asset=${body.asset}. Tokens (ERC-20/TRC-20/SPL) are rejected.`,
      },
    });
  }
  if (!isValidAddressForNetwork(body.network, body.toAddress)) {
    return reply.status(400).send({ error: { code: 'INVALID_ADDRESS', message: 'Invalid destination for ' + body.network } });
  }
  const perAsset = process.env['SIGNER_MAX_SEND_' + body.asset];
  const maxSend = perAsset || process.env.SIGNER_MAX_SEND_AMOUNT || '100000';
  let amountBig: bigint;
  try {
    amountBig = parseDecimalToBigInt(body.amount);
  } catch {
    return reply.status(400).send({ error: { code: 'INVALID_AMOUNT', message: 'Invalid send amount' } });
  }
  if (amountBig <= 0n) {
    return reply.status(400).send({ error: { code: 'INVALID_AMOUNT', message: 'Amount must be positive' } });
  }
  if (amountBig > parseDecimalToBigInt(maxSend)) {
    return reply.status(400).send({ error: { code: 'AMOUNT_TOO_LARGE', message: 'Amount exceeds signer per-send maximum for ' + body.asset + ' (' + maxSend + ' ' + body.asset + ')' } });
  }
  try {
    const auth = await createAuthorization(body.correlationId, payload, body.approval ?? null);
    req.log.info({ correlationId: body.correlationId, network: body.network, asset: body.asset, amount: body.amount, authorizationId: auth.authorizationId, approvalKeyId: body.approval?.keyId ?? null }, 'send authorization issued');
    return { authorizationId: auth.authorizationId, expiresAt: auth.expiresAt, correlationId: body.correlationId };
  } catch (e: any) {
    const code = e?.code || 'AUTHORIZATION_FAILED';
    const message = String(e?.message || e).slice(0, 500);
    req.log.warn({ correlationId: body.correlationId, network: body.network, code, message }, 'send authorization refused');
    const policyCodes = new Set(['TX_NOT_AUTHORIZED', 'APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'DAILY_LIMIT_EXCEEDED', 'INVALID_AMOUNT']);
    if (policyCodes.has(code)) return reply.status(400).send({ error: { code, message } });
    return reply.status(500).send({ error: { code: 'AUTHORIZATION_FAILED', message: 'Signer authorization failed' } });
  }
});

const signSchema = z.object({
  correlationId: z.string().min(1).max(256),
  authorizationId: z.string().min(1).max(200),
  fromUserId: z.string().min(1),
  network: z.nativeEnum(Network),
  asset: z.nativeEnum(AssetCode),
  amount: z.string().min(1),
  toAddress: z.string().min(1),
  fromIndex: z.number().int().min(0).max(1_000_000).default(0),
});

app.post('/v1/sign-and-broadcast', rateLimitFor('SIGNER_RATE_LIMIT_BROADCAST_MAX', 120), async (req, reply) => {
  const parsed = signSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: { code: 'INVALID_ADDRESS', message: parsed.error.message } });
  }
  const body = parsed.data;
  const payload = {
    fromUserId: body.fromUserId,
    network: body.network,
    asset: body.asset,
    amount: body.amount,
    toAddress: body.toAddress,
    fromIndex: body.fromIndex,
  };

  if (!isNativePair(body.network, body.asset)) {
    return reply.status(400).send({
      error: {
        code: 'UNSUPPORTED',
        message: `Only native currency is supported for ${body.network}; got asset=${body.asset}. Tokens (ERC-20/TRC-20/SPL) are rejected.`,
      },
    });
  }
  if (!isValidAddressForNetwork(body.network, body.toAddress)) {
    return reply.status(400).send({ error: { code: 'INVALID_ADDRESS', message: 'Invalid destination for ' + body.network } });
  }
  // Signer-side ceiling: PER-ASSET, in the asset's own units (a single
  // cross-asset number is 100000 BTC in one shot). SIGNER_MAX_SEND_AMOUNT is
  // the legacy global fallback; SIGNER_MAX_SEND_<ASSET> (e.g.
  // SIGNER_MAX_SEND_BTC=2) wins per asset, and a per-asset value that is
  // unset fails closed to the global -- operators must set tight per-asset
  // ceilings for BTC/ETH/SOL etc. (see .env.example).
  const perAsset = process.env['SIGNER_MAX_SEND_' + body.asset];
  const maxSend = perAsset || process.env.SIGNER_MAX_SEND_AMOUNT || '100000';
  if (parseDecimalToBigInt(body.amount) > parseDecimalToBigInt(maxSend)) {
    return reply.status(400).send({ error: { code: 'AMOUNT_TOO_LARGE', message: 'Amount exceeds signer per-send maximum for ' + body.asset + ' (' + maxSend + ' ' + body.asset + ')' } });
  }

  // CLAIM BEFORE BROADCAST (durable, Postgres-backed). A retry with the same
  // correlationId + payload returns the original txHash instead of paying again;
  // a retry while the first attempt is in flight is rejected, never duplicated.
  const claim = await claimBroadcast(body.correlationId, payload);
  if (claim.kind === 'completed') {
    req.log.info({ correlationId: body.correlationId, network: body.network, txHash: claim.txHash }, 'idempotent replay');
    return { txHash: claim.txHash, network: body.network, correlationId: body.correlationId };
  }
  if (claim.kind === 'payload-mismatch') {
    return reply.status(409).send({ error: { code: 'CORRELATION_PAYLOAD_MISMATCH', message: 'correlationId was already used for a different send' } });
  }
  if (claim.kind === 'in-flight') {
    return reply.status(409).send({ error: { code: 'BROADCAST_IN_PROGRESS', message: 'A broadcast with this correlationId is already in progress' } });
  }
  if (claim.kind === 'unknown') {
    // A previous attempt may have landed. NEVER re-broadcast blindly: the
    // API must run on-chain discovery first (and, if it positively proves
    // nothing landed, resolve the row via /v1/resolve-unknown or an
    // operator). Unknown is not retryable-as-send.
    return reply.status(409).send({ error: { code: 'BROADCAST_UNKNOWN', message: 'Previous broadcast outcome unknown for this correlationId; run on-chain discovery before any re-send' } });
  }

  // Step 2: atomically consume the single-use authorization token AND reserve
  // the daily spend (per-user + global, UTC day) BEFORE anything is signed or
  // broadcast. If this fails, nothing is sent and the claim is marked FAILED
  // (definite), so a retry must obtain a fresh authorization.
  let reservation: { day: string; amountBig: bigint } | null = null;
  try {
    reservation = await consumeAuthorizationAndReserve(body.authorizationId, body.correlationId, payload);
  } catch (e: any) {
    const code = e?.code || 'AUTHORIZATION_REQUIRED';
    const message = String(e?.message || e).slice(0, 500);
    const definite = isDefiniteNoBroadcastCode(code);
    await failBroadcast(body.correlationId, code + ': ' + message, { definite }).catch(() => undefined);
    req.log.warn({ correlationId: body.correlationId, network: body.network, code, message }, 'send authorization rejected');
    return reply.status(definite ? 400 : 500).send({ error: { code: definite ? code : 'AUTHORIZATION_FAILED', message: definite ? message : 'Signer authorization failed' } });
  }

  try {
    const keys = deriveKeys(MASTER, MNEMONIC, body.fromUserId, body.network, body.asset, body.fromIndex, btcHrp());
    // Serialize nonce/sequence/UTXO selection + signing + relay per source
    // address: concurrent sends from the shared pool wallet (or any address)
    // would otherwise pick the same nonce/UTXOs and collide. Different source
    // addresses still broadcast in parallel.
    const txHash = await senderQueue.run(senderKey(body.network, keys.address), () => signAndBroadcast({
      keys,
      network: body.network,
      asset: body.asset,
      amount: body.amount,
      toAddress: body.toAddress,
      // Persist the signed hash BEFORE broadcast: post-error discovery then
      // verifies this exact hash (never a look-alike transfer).
      onSigned: async (signedHash) => { await recordSignedBroadcast(body.correlationId, body.network, signedHash); },
    }));
    if (!txHash || String(txHash).startsWith('mock_')) {
      // No hash returned: cannot prove nothing landed -> UNKNOWN, not FAILED.
      await failBroadcast(body.correlationId, 'No real on-chain txHash returned (outcome unknown)', { definite: false });
      return reply.status(500).send({ error: { code: 'BROADCAST_UNKNOWN', message: 'No real on-chain txHash returned; outcome unknown, discovery required before retry' } });
    }
    await completeBroadcast(body.correlationId, txHash);
    req.log.info({ correlationId: body.correlationId, network: body.network, txHash }, 'broadcast ok');
    return { txHash, network: body.network, correlationId: body.correlationId };
  } catch (e: any) {
    const code = e?.code || 'BROADCAST_FAILED';
    const message = String(e?.message || e).slice(0, 500);
    // The tx may still have landed despite the error (timeout after send).
    // Only POSITIVE pre-broadcast refusals become reclaimable FAILED; any
    // ambiguous error is UNKNOWN (never auto-reclaimed, never re-sent).
    // The API side runs discovery and may call /v1/resolve-unknown only
    // when discovery positively proves nothing landed.
    const definite = isDefiniteNoBroadcastCode(code);
    await failBroadcast(body.correlationId, code + ': ' + message, { definite }).catch(() => undefined);
    // Refund the reserved daily spend ONLY on a definite pre-broadcast
    // failure (nothing signed/sent). COMPLETED keeps it; UNKNOWN keeps it too
    // (fail closed -- the tx may have landed).
    if (definite && reservation) {
      await releaseDailySpend(body.asset, body.fromUserId, reservation.amountBig, reservation.day).catch((re: any) => {
        req.log.error({ correlationId: body.correlationId, err: String(re?.message || re) }, 'failed to release daily spend reservation');
      });
    }
    req.log.error({ correlationId: body.correlationId, network: body.network, code, message, definite }, 'broadcast failed');
    const status = code === 'FEE_TOO_HIGH' ? 429 : code === 'INSUFFICIENT_FUNDS' || code === 'INVALID_ADDRESS' || code === 'UNSUPPORTED' ? 400 : definite ? 400 : 409;
    const outCode = definite ? code : code === 'BROADCAST_FAILED' ? 'BROADCAST_UNKNOWN' : code;
    return reply.status(status).send({ error: { code: outCode, message } });
  }
});

// Exact-hash lookup for API-side post-error discovery (same shared token).
app.get('/v1/broadcasts/:correlationId', rateLimitFor('SIGNER_RATE_LIMIT_LOOKUP_MAX', 600), async (req) => {
  const row = await lookupBroadcast(String((req.params as any).correlationId ?? ''));
  return row ?? { correlationId: String((req.params as any).correlationId ?? ''), network: null, status: 'NOT_FOUND', txHash: null };
});

const resolveSchema = z.object({ correlationId: z.string().min(1).max(256), provenNotSent: z.literal(true) });
// API/operator endpoint: call ONLY after on-chain discovery positively
// proves no tx landed for this correlationId. Flips UNKNOWN -> FAILED so a
// retry may reclaim. Authenticated by the same shared token (onRequest hook).
app.post('/v1/resolve-unknown', rateLimitFor('SIGNER_RATE_LIMIT_RESOLVE_MAX', 60), async (req, reply) => {
  const parsed = resolveSchema.safeParse(req.body);
  if (!parsed.success) return reply.status(400).send({ error: { code: 'INVALID_ADDRESS', message: 'Body must be {correlationId, provenNotSent:true}' } });
  await resolveUnknownAsNotSent(parsed.data.correlationId);
  return { ok: true, correlationId: parsed.data.correlationId };
});

process.on('SIGTERM', async () => { await app.close().catch(() => undefined); process.exit(0); });

await app.listen({ host: HOST, port: PORT });
app.log.info(`Signer process listening on ${HOST}:${PORT}`);
void envModule;

