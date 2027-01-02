import { z } from 'zod';
import { validateMnemonic } from 'bip39';

/**
 * Centralised, fail-fast environment validation.
 * - Production secrets must be >= 64 chars and not known placeholders.
 * - JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ.
 * - CORS origins must be an explicit allow-list (no "*"), HTTPS in production.
 * - TRUST_PROXY defaults to false; only enable behind a known proxy.
 */

const KNOWN_PLACEHOLDER_PATTERNS = [
  /change[-_ ]?me/i,
  /super-secure/i,
  /placeholder/i,
  /example/i,
  /marketplace_secret/i,
  /^secret$/i,
  /^password/i,
];

function isPlaceholder(value: string): boolean {
  return KNOWN_PLACEHOLDER_PATTERNS.some((re) => re.test(value));
}
function parseDecimalSafe(v: string): number { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function strongSecret(field: string) {
  return z
    .string()
    .min(64, field + ' must be at least 64 characters')
    .refine((v) => !isPlaceholder(v), {
      message: field + ' must not be a placeholder - generate a random secret (openssl rand -hex 64)',
    });
}

export const passwordPolicy = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Z]/, 'Password must contain an uppercase letter')
  .regex(/[a-z]/, 'Password must contain a lowercase letter')
  .regex(/[0-9]/, 'Password must contain a number')
  .regex(/[^A-Za-z0-9]/, 'Password must contain a symbol');

const duration = z.string().regex(/^\d+[smhd]$/, 'Duration must look like 15m, 1h, 7d');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().min(1).default('0.0.0.0'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    TRUST_PROXY: z.string().optional().transform((v) => v === 'true'),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    JWT_ACCESS_SECRET: strongSecret('JWT_ACCESS_SECRET'),
    JWT_REFRESH_SECRET: strongSecret('JWT_REFRESH_SECRET'),
    JWT_ACCESS_EXPIRES_IN: duration.default('15m'),
    JWT_REFRESH_EXPIRES_IN: duration.default('7d'),
    ARGON2_MEMORY_COST: z.coerce.number().int().min(19456).max(262144).default(65536),
    ARGON2_TIME_COST: z.coerce.number().int().min(2).max(10).default(3),
    ARGON2_PARALLELISM: z.coerce.number().int().min(1).max(8).default(1),
    CORS_ORIGIN: z.string().trim().default('http://localhost:3000'),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(200),
    RATE_LIMIT_TIME_WINDOW: z.string().default('1 minute'),
    RATE_LIMIT_AUTH_MAX: z.coerce.number().int().min(1).default(10),
    RATE_LIMIT_AUTH_WINDOW: z.string().default('1 minute'),
    // Per-account lockout (complements the per-IP auth rate limit): after
    // ACCOUNT_LOCKOUT_MAX_ATTEMPTS failures inside ACCOUNT_LOCKOUT_WINDOW the
    // account is locked for ACCOUNT_LOCKOUT_DURATION. Separate counters for
    // password login and TOTP verification.
    ACCOUNT_LOCKOUT_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
    ACCOUNT_LOCKOUT_WINDOW: duration.default('15m'),
    ACCOUNT_LOCKOUT_DURATION: duration.default('15m'),
    BODY_LIMIT: z.coerce.number().int().min(1024).max(1048576).default(65536),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    SMTP_SECURE: z.string().optional().transform((v) => v === 'true'),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().default('P2P Marketplace <noreply@marketplace.local>'),
    APP_URL: z.string().url().default('http://localhost:3000'),
    FRONTEND_URL: z.string().url().default('http://localhost:5173'),
    SEED_ON_START: z.string().optional().transform((v) => v === 'true'),
    SEED_ADMIN_EMAIL: z.string().email().toLowerCase().trim().optional(),
    SEED_ADMIN_PASSWORD: z.string().max(128).optional(),
    ENABLE_SWAGGER: z.string().optional().transform((v) => v === 'true'),
    // 32-byte key (64 hex chars or base64) encrypting TOTP secrets at rest.
    TOTP_ENC_KEY: z.string().min(32, 'TOTP_ENC_KEY must be at least 32 characters (use 64 hex chars)').refine((v) => /^[0-9a-fA-F]{64}$/.test(v) || Buffer.from(v, 'base64').length === 32, { message: 'TOTP_ENC_KEY must be 64 hex chars (or base64 encoding of 32 bytes)' }).optional(),
    // When true, unverified emails cannot log in. Default true.
    // --- Crypto custody: real RPC verification only; no mock provider in runtime. ---
    ESCROW_ENABLED: z.string().optional().transform((v) => v !== 'false'),
    WALLET_MASTER_SECRET: z.string().min(32).optional(),
    WALLET_MNEMONIC: z.string().optional(),
    BTC_FEE_SAT_VBYTE: z.coerce.number().min(1).max(10000).default(10),
    ESPLORA_API_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    DEPOSIT_SCAN_INTERVAL_SEC: z.coerce.number().int().min(5).max(3600).default(30),
    DEPOSIT_SCAN_BLOCKS: z.coerce.number().int().min(10).max(100000).default(2000),
    // Event-driven first (Alchemy Notify webhooks); polling is a bounded hot-set
    // retry/safety layer plus a slow full sweep. All can be tuned or disabled.
    DEPOSIT_POLL_ENABLED: z.string().optional().transform((v) => v !== 'false'),
    DEPOSIT_HOT_WINDOW_SEC: z.coerce.number().int().min(60).max(86400).default(1800),
    DEPOSIT_FULL_SWEEP_INTERVAL_SEC: z.coerce.number().int().min(60).max(86400).default(600),
    DEPOSIT_SCAN_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
    // Address sharding: run N scanner replicas, each configured with a distinct
    // index (0..N-1). Each shard watches only the addresses whose stable hash
    // falls into its shard (union = all addresses, no gaps/overlap) and keeps
    // its own scan cursor, so shards never advance past each other's blocks.
    DEPOSIT_SCAN_SHARD_COUNT: z.coerce.number().int().min(1).max(1000).default(1),
    DEPOSIT_SCAN_SHARD_INDEX: z.coerce.number().int().min(0).max(999).default(0),
    // Single scan leader per shard via a DB lease: only one API/worker replica
    // runs scan ticks at a time (fail-closed if the lease check errors).
    WATCHER_LEADER_ELECTION: z.string().optional().transform((v) => v !== 'false'),
    WATCHER_LEADER_TTL_SEC: z.coerce.number().int().min(30).max(3600).default(300),
    WATCHER_INSTANCE_ID: z.string().optional(), // defaults to hostname:pid:random
    DEPOSIT_EVM_BLOCK_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(4),
    DEPOSIT_SCAN_MAX_BLOCKS_PER_TICK: z.coerce.number().int().min(10).max(2000).default(200),
    // Per-address transaction history pagination for account-based scanners
    // (Solana signatures, XRP account_tx, TRON account txs, BTC Esplora txs).
    // A busy pool/hot address exceeds one small page; paginate up to max pages.
    DEPOSIT_SCAN_TX_PAGE_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
    DEPOSIT_SCAN_MAX_TX_PAGES: z.coerce.number().int().min(1).max(100).default(20),
    // --- Event-driven detection (webhook-primary; polling is the fallback) ---
    // EVM fallback path: 'alchemy' uses alchemy_getAssetTransfers per hot address
    // (one indexed query per watched address, no full-block walks). 'block' keeps
    // the legacy eth_getBlockByNumber(full txs) walk. Auto: Alchemy when the RPC
    // is an Alchemy URL, else block walk. Override with DEPOSIT_EVM_SCAN_MODE.
    DEPOSIT_EVM_SCAN_MODE: z.enum(['auto', 'alchemy', 'block']).default('auto'),
    // Per-address alchemy_getAssetTransfers cap per tick (pages of 1000).
    DEPOSIT_EVM_TRANSFERS_PER_ADDRESS: z.coerce.number().int().min(1).max(10000).default(50),
    // Extra confirmation lag subtracted from head before querying transfers, so
    // a reorg cannot make us enqueue-then-miss a vanished tx (ChainService also
    // re-verifies, this just avoids wasted jobs).
    DEPOSIT_EVM_CONFIRMATION_LAG: z.coerce.number().int().min(0).max(1000).default(0),
    // Non-EVM webhook hints (BTC mempool.space-style relays, TRON TronGrid/
    // QuickNode-style relays, XRP validated-ledger relays). Every hint is
    // signature-verified and re-verified on-chain before credit; the pollers
    // in watcher.service.ts remain the fallback. Empty = route disabled (401).
    CHAIN_WEBHOOK_SECRET: z.string().trim().optional(),
    CHAIN_WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().min(30).max(3600).default(300),
    // XRP validated-transaction stream (xrpl.js WebSocket subscribe). Off unless
    // XRP_WS_URL is set; reconnects with backoff and replays the poll gap.
    XRP_STREAM_ENABLED: z.string().optional().transform((v) => v === 'true'),
    // QuickNode Webhooks/Streams (TRON mainnet+Nile, XRPL, BTC wallet-filter
    // templates): POST /api/escrow/webhooks/quicknode. Signature is hex
    // HMAC-SHA256(securityToken, X-QN-Nonce + X-QN-Timestamp + rawBody) — no
    // separators, token used as UTF-8 text (QUICKNODE_WEBHOOK_SECRET). Optional
    // timestamp tolerance (0 = off; unit of X-QN-Timestamp is undocumented, and
    // retries/replays resend original headers, so default off). Empty = 401.
    QUICKNODE_WEBHOOK_SECRET: z.string().trim().optional(),
    QUICKNODE_WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().min(0).max(86400).default(0),
    // QuickNode RPC endpoints for ETH/BSC/Sepolia/Solana (full per-endpoint
    // URLs from the QuickNode dashboard incl. the token path segment — unlike
    // Alchemy there is no single key-in-URL pattern, one URL per chain/cluster).
    // When set alongside ALCHEMY_API_KEY, RPC calls ROTATE between providers
    // (round-robin per call/tick) and a provider that answers 429/outage is
    // cooled down, so neither quota takes all the hits.
    QUICKNODE_RPC_URL_ETHEREUM: z.string().trim().refine((v)=>!v||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    QUICKNODE_RPC_URL_SEPOLIA: z.string().trim().refine((v)=>!v||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    QUICKNODE_RPC_URL_BSC: z.string().trim().refine((v)=>!v||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    QUICKNODE_RPC_URL_SOLANA: z.string().trim().refine((v)=>!v||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    QUICKNODE_RPC_URL_SOLANA_DEVNET: z.string().trim().refine((v)=>!v||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    // 'auto' = rotate across every configured provider (explicit pin,
    // Alchemy, QuickNode); pin one provider by setting the others' mode here.
    RPC_PROVIDER_MODE: z.enum(['auto', 'alchemy', 'quicknode', 'explicit']).default('auto'),
    // Seconds a provider is skipped after a 429/rate-limit response, and after
    // other RPC failures (doubles up to 5min, then the other provider serves).
    RPC_RATE_LIMIT_COOLDOWN_SEC: z.coerce.number().int().min(5).max(3600).default(60),
    RPC_FAILURE_COOLDOWN_SEC: z.coerce.number().int().min(1).max(3600).default(15),
    // --- Alchemy free tier (https://dashboard.alchemy.com/) ---
    // ALCHEMY_API_KEY: free RPC + data API key; used to derive RPC URLs for
    // Sepolia/Ethereum/BSC/Solana mainnet+devnet.
    // ALCHEMY_NOTIFY_AUTH_TOKEN: Notify API management token (webhook sync script).
    // ALCHEMY_WEBHOOK_SIGNING_KEY(S): verify X-Alchemy-Signature on inbound events.
    ALCHEMY_API_KEY: z.string().trim().optional(),
    ALCHEMY_NOTIFY_AUTH_TOKEN: z.string().trim().optional(),
    ALCHEMY_WEBHOOK_URL: z.string().trim().optional(),
    ALCHEMY_WEBHOOK_SIGNING_KEY: z.string().trim().optional(),
    ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON: z.string().optional(),
    ALCHEMY_WEBHOOK_IDS_JSON: z.string().optional(),
    SIGNER_ENABLED: z.string().optional().transform((v) => v === 'true'),
    SIGNER_URL: z.string().refine((v)=>!v||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid SIGNER_URL'}).optional(),
    SIGNER_SHARED_SECRET: z.string().min(32).optional(),
    SIGNER_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    // --- mTLS between API/worker and signer (see docker-compose cert-init) ---
    // SIGNER_TLS_ENABLED=true: API/worker connect to https:// SIGNER_URL with
    // a client certificate; the signer requires a client cert signed by the
    // shared CA. Disable only for local plaintext development.
    SIGNER_TLS_ENABLED: z.string().optional().transform((v) => v === 'true'),
    // Signer SERVER side (only set on the signer service).
    SIGNER_TLS_CERT_FILE: z.string().optional(),
    SIGNER_TLS_KEY_FILE: z.string().optional(),
    SIGNER_TLS_CLIENT_CERT_REQUIRED: z.string().optional().transform((v) => v !== 'false'),
    // API/worker CLIENT side.
    SIGNER_TLS_CLIENT_CERT_FILE: z.string().optional(),
    SIGNER_TLS_CLIENT_KEY_FILE: z.string().optional(),
    // CA bundle verifying the signer cert (also the CA that signed the client cert on the signer side).
    SIGNER_TLS_CA_FILE: z.string().optional(),
    // Optional SNI/verification name override (e.g. signer when connecting by IP).
    SIGNER_TLS_SERVER_NAME: z.string().optional(),
    // API/worker -> signer HTTP timeout. Broadcasting no longer waits for an
    // on-chain confirmation, so this only needs to cover sign + submit (and
    // slower paths such as XMR wallet-RPC transfer).
    SIGNER_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).default(60000),
    // Hard signer-side ceiling per broadcast (decimal string, same units as asset).
    // A caller with the shared token still cannot drain more than this per send.
    SIGNER_MAX_SEND_AMOUNT: z.string().regex(/^\d+(\.\d{1,18})?$/, { message: 'SIGNER_MAX_SEND_AMOUNT must be a positive decimal string' }).default('100000'),
    PAYMENT_DETAILS_ENC_KEY: z.string().min(32).optional(),
    WEBHOOK_SECRET: z.string().min(16).optional(),
    WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().min(30).max(3600).default(300),
    BTC_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(3),
    ETH_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(12),
    TRON_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(19),
    SOL_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(32),
    BSC_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(15),
    // Platform profit: 1% (100bps) by default, hard-capped at 2% (200bps). Charged once at
    // release (net of payout) and broadcast to PLATFORM_FEE_ADDRESSES_JSON wallet per network.
    ESCROW_FEE_BPS: z.coerce.number().int().min(100).max(200).default(100),
    DEPOSIT_EXPIRY_MINUTES: z.coerce.number().int().min(5).max(10080).default(1440),
    FIAT_EXPIRY_MINUTES: z.coerce.number().int().min(5).max(10080).default(1440),
    CHAIN_PROVIDER: z.literal('real').default('real'),
    SEPOLIA_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    ETH_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    BSC_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    TRON_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    // Optional TronGrid API key (TRON-PRO-API-KEY header): raises rate limits
    // on api.trongrid.io. Empty/unset = unauthenticated requests.
    TRON_API_KEY: z.string().trim().optional(),
    BTC_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    BTC_NETWORK: z.enum(['mainnet','signet','regtest','testnet']).default('mainnet'),
    SOLANA_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).default('https://api.mainnet-beta.solana.com'),
    // SOLANA_DEVNET gets its OWN RPC (never the mainnet URL): verification also
    // pins the RPC genesis hash per network, so a devnet tx cannot verify as
    // SOLANA (or vice versa) even if both URLs were pointed at one cluster.
    SOLANA_DEVNET_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).default('https://api.devnet.solana.com'),
    SOLANA_CLUSTER: z.enum(['mainnet-beta','devnet','testnet']).default('mainnet-beta'),
    // When true, SOLANA_DEVNET deposits are refused at verification outright
    // (used as a belt-and-braces kill switch; verification is already pinned
    // to the devnet genesis hash via SOLANA_DEVNET_RPC_URL).
    SOLANA_DEVNET_ENABLED: z.string().optional().transform((v) => v !== 'false'),
    XRP_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).default('https://s1.ripple.com:51234'),
    XRP_WS_URL: z.string().refine((v)=>v===''||(()=>{const u=new URL(v);return u.protocol==='ws:'||u.protocol==='wss:'})(),{message:'XRP_WS_URL must use ws:// or wss://'}).optional(),
    XMR_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    XMR_WALLET_RPC_URL: z.string().refine((v)=>v===''||(()=>{try{new URL(v);return true}catch{return false}})(),{message:'Invalid url'}).optional(),
    // Hardcoded platform profit wallet(s), JSON map network->native address, e.g.
    // {"SEPOLIA":"0x...","BITCOIN":"tb1...","SOLANA_DEVNET":"..."}. REQUIRED (per network in
    // use) whenever a fee is charged; release fails closed before claim if missing/invalid.
    PLATFORM_FEE_ADDRESSES_JSON: z.string().optional(),
    EMAIL_VERIFICATION_REQUIRED: z.string().optional().transform((v) => v !== 'false'),
    // Custodial fixed-denomination pool (mixer) is a BUILTIN feature: always enabled,
    // not feature-flagged. (MIXER_ENABLED env is ignored/removed.)
    MIXER_MIN_EPOCH_NOTES: z.coerce.number().int().min(1).max(10000).default(2),
    MIXER_MIN_DELAY_SEC: z.coerce.number().int().min(0).max(86400).default(60),
    // A forced/internal epoch still requires at least this many DISTINCT
    // users among queued payouts (parts from one user never count twice),
    // unless MIXER_MIN_DISTINCT_USERS=1. See PoolService.epochReady.
    MIXER_MIN_DISTINCT_USERS: z.coerce.number().int().min(1).max(10000).default(2),
    // Periodic epoch sweep: how often the worker timer checks QUEUED
    // payouts and settles ready epochs (so they never sit until other
    // activity or a staff action). 0 disables the timer.
    MIXER_EPOCH_SWEEP_SEC: z.coerce.number().int().min(0).max(3600).default(15),
    // DEAD payout jobs are auto-requeued at most this many times with
    // backoff before the payout is parked FAILED via failPayout (which
    // reverses the debit exactly once). 0 = park FAILED on first DEAD.
    MIXER_PAYOUT_MAX_REQUEUES: z.coerce.number().int().min(0).max(100).default(5),
    ADDRESS_BLOCKLIST: z.string().default(''),
    // --- Custody hardening: claim-first broadcast, velocity, rate limits, KMS, reconciliation ---
    TOTP_STEP_UP_REQUIRED: z.string().optional().transform((v) => v !== 'false'), // fresh TOTP code for withdrawals / payout changes
    WITHDRAWAL_TX_LIMIT: z.string().default('1000'), // legacy raw-unit (ignored when USD caps enforced; kept for back-compat validation)
    WITHDRAWAL_DAILY_LIMIT: z.string().default('10000'), // legacy raw-unit (ignored when USD caps enforced)
    // USD-denominated caps (the real limits). Amounts are compared after
    // converting with ASSET_USD_PRICES_JSON; unpriced assets fail closed.
    WITHDRAWAL_TX_LIMIT_USD: z.string().default('10000'), // max USD value per withdrawal
    WITHDRAWAL_DAILY_LIMIT_USD: z.string().default('50000'), // max USD value per rolling 24h
    // Max fixed-denomination parts a single mixed withdrawal may decompose
    // into. Each part is a pool note + ledger rows created in one serializable
    // transaction; a huge fan-out caused timeouts and retry storms.
    WITHDRAWAL_MAX_MIXED_PARTS: z.coerce.number().int().min(1).max(1000).default(50),
    ASSET_USD_PRICES_JSON: z.string().optional(), // e.g. {"BTC":100000,"ETH":3000,"USDT":1,"XMR":160,"SOL":150,"BNB":600,"USDT":1,"USDC":1}
    // Owner privacy-delay bounds used when a user has no narrower persisted
    // range; per-user values live on User.privacyMin/MaxDelaySec.
    PRIVACY_MIN_DELAY_SEC: z.coerce.number().int().min(0).max(604800).default(300),
    PRIVACY_MAX_DELAY_SEC: z.coerce.number().int().min(0).max(604800).default(3600),
    // Per-asset signer ceilings (asset units), e.g. SIGNER_MAX_SEND_BTC=2.
    // Dynamic keys (SIGNER_MAX_SEND_<ASSET>) are read directly from
    // process.env by the signer; only the legacy global is schema'd here.
    SIGNER_MAX_SEND_BTC: z.string().optional(),
    SIGNER_MAX_SEND_ETH: z.string().optional(),
    SIGNER_MAX_SEND_BNB: z.string().optional(),
    SIGNER_MAX_SEND_SOL: z.string().optional(),
    SIGNER_MAX_SEND_TRX: z.string().optional(),
    SIGNER_MAX_SEND_XRP: z.string().optional(),
    SIGNER_MAX_SEND_XMR: z.string().optional(),
    RATE_LIMIT_MONEY_MAX: z.coerce.number().int().min(1).default(15), // tighter than RATE_LIMIT_MAX
    RATE_LIMIT_MONEY_WINDOW: z.string().default('1 minute'),
    RECONCILE_INTERVAL_SEC: z.coerce.number().int().min(10).max(3600).default(300), // 5-15 min recommended
    GAS_RESERVE_DEFAULT: z.string().regex(/^\d+(\.\d{1,18})?$/).default('0'), // native units kept back for chain gas in escrow releases (see utils/money.ts gasReserveFor)
    // Explicit per-note pool network fee charged on top of the fixed
    // denomination (see utils/money.ts poolNetworkFeeFor); optional, built-in
    // realistic defaults apply when unset.
    POOL_NETWORK_FEE_DEFAULT: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_BTC: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_ETH: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_BNB: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_SOL: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_TRX: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_XRP: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    POOL_NETWORK_FEE_XMR: z.string().regex(/^\d+(\.\d{1,18})?$/).optional(),
    DEPOSIT_CONFIRMING_TIMEOUT_MINUTES: z.coerce.number().int().min(60).max(10080).default(1440), // CONFIRMING -> FAILED floor; per-network timeouts in config/networks.ts always win when longer
    RECONCILE_STUCK_MINUTES: z.coerce.number().int().min(60).max(10080).default(1440), // was 5: longer than any chain confirmation window (see networks.ts per-network timeouts)
    // --- Redis / multi-instance (discussion store, rate-limit store, BullMQ transport) ---
    REDIS_URL: z.string().refine((v) => !v || /^rediss?:\/\//.test(v), { message: 'REDIS_URL must start with redis:// or rediss://' }).optional(),
    DISCUSSION_STORE: z.enum(['memory', 'redis']).optional(), // default: redis when REDIS_URL set, else memory
    DISCUSSION_TTL_SEC: z.coerce.number().int().min(0).max(31536000).default(604800), // 7 days; 0 = no expiry
    PROCESS_ROLE: z.enum(['api', 'worker', 'all']).default('all'),
    JOB_QUEUE: z.enum(['db', 'bullmq']).optional(), // default: bullmq when REDIS_URL set, else db polling
    // A BackgroundJob claimed PROCESSING whose worker crashed or stalled is
    // reclaimed after this lease: FAILED + retried (or DEAD once attempts are
    // exhausted). Without it the row stays PROCESSING forever and its dedupe
    // key blocks every later enqueue of the same work (stalled deposits/payouts).
    JOB_PROCESSING_LEASE_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
    // Terminal (DONE/DEAD) BackgroundJob rows older than this are purged by
    // the reconciler leader so the queue table stays bounded. 0 disables.
    JOB_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(30),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
    // --- Fee caps (signer enforces; 0 = disabled) ---
    EVM_MAX_FEE_GWEI: z.coerce.number().min(0).max(100000).default(0),
    EVM_MAX_PRIORITY_GWEI: z.coerce.number().min(0).max(100000).default(0),
    EVM_GAS_BUFFER_PCT: z.coerce.number().int().min(0).max(200).default(20),
    BTC_MAX_FEE_SAT_VBYTE: z.coerce.number().min(0).max(10000).default(0),
    // Seller release trigger step-up. Default true in production, false otherwise (back-compat for dev).
    TOTP_STEP_UP_ON_RELEASE: z.string().optional().transform((v) => v ? v === 'true' : process.env.NODE_ENV === 'production'),
  })
  .superRefine((data, ctx) => {
    if (data.ESCROW_ENABLED) {
      const hasRemote = Boolean(data.SIGNER_ENABLED && data.SIGNER_URL && data.SIGNER_SHARED_SECRET);
      if (!data.WALLET_MASTER_SECRET && !hasRemote) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WALLET_MASTER_SECRET'], message: 'WALLET_MASTER_SECRET required when escrow enabled unless remote SIGNER_ENABLED+SIGNER_URL+SIGNER_SHARED_SECRET' });
      else if (data.NODE_ENV === 'production' && data.WALLET_MASTER_SECRET && data.WALLET_MASTER_SECRET.length < 64) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WALLET_MASTER_SECRET'], message: 'WALLET_MASTER_SECRET must be >=64 chars in production' });
      if (!data.WEBHOOK_SECRET) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WEBHOOK_SECRET'], message: 'WEBHOOK_SECRET required when escrow enabled' });
      if (!data.PAYMENT_DETAILS_ENC_KEY) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PAYMENT_DETAILS_ENC_KEY'], message: 'PAYMENT_DETAILS_ENC_KEY required when escrow enabled' });
      const secs = [data.WALLET_MASTER_SECRET, data.WEBHOOK_SECRET, data.PAYMENT_DETAILS_ENC_KEY].filter(Boolean);
      if (new Set(secs).size !== secs.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WALLET_MASTER_SECRET'], message: 'Escrow secrets must all differ' });
      for (const [field, val] of [['WALLET_MASTER_SECRET', data.WALLET_MASTER_SECRET], ['WEBHOOK_SECRET', data.WEBHOOK_SECRET], ['PAYMENT_DETAILS_ENC_KEY', data.PAYMENT_DETAILS_ENC_KEY]] as const) {
        if (val && isPlaceholder(val)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: field + ' must not be a placeholder - generate a random secret' });
      }
      if (data.NODE_ENV === 'production') {
        if (data.WEBHOOK_SECRET && data.WEBHOOK_SECRET.length < 32) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WEBHOOK_SECRET'], message: 'WEBHOOK_SECRET must be >=32 chars in production' });
        if (data.PAYMENT_DETAILS_ENC_KEY && !/^[0-9a-fA-F]{64}$/.test(data.PAYMENT_DETAILS_ENC_KEY)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PAYMENT_DETAILS_ENC_KEY'], message: 'PAYMENT_DETAILS_ENC_KEY must be 64 hex chars in production' });
        if (!data.TOTP_ENC_KEY) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['TOTP_ENC_KEY'], message: 'TOTP_ENC_KEY is required in production' });
      }
      if (data.WALLET_MNEMONIC && !validateMnemonic(data.WALLET_MNEMONIC.trim())) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WALLET_MNEMONIC'], message: 'WALLET_MNEMONIC is not a valid BIP39 mnemonic' });
      // SIGNER_ENABLED=true broadcasts with local env-derived keys (WALLET_MASTER_SECRET /
      // WALLET_MNEMONIC). (Removed the unused KMS stub: it was never wired to any signer.)
      if (data.SIGNER_ENABLED) {
        if (data.NODE_ENV === 'production' && data.CHAIN_PROVIDER !== 'real') {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SIGNER_ENABLED'], message: 'SIGNER_ENABLED=true requires CHAIN_PROVIDER=real' });
        }
        if (!data.SIGNER_URL) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SIGNER_URL'], message: 'SIGNER_URL required when SIGNER_ENABLED=true (e.g. http://127.0.0.1:8081)' });
        }
        if (!data.SIGNER_SHARED_SECRET || data.SIGNER_SHARED_SECRET.length < 32) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SIGNER_SHARED_SECRET'], message: 'SIGNER_SHARED_SECRET (>=32) required when SIGNER_ENABLED=true' });
        }
        if (data.SIGNER_TLS_ENABLED) {
          if (!data.SIGNER_URL || !/^https:\/\//i.test(data.SIGNER_URL)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SIGNER_URL'], message: 'SIGNER_URL must use https:// when SIGNER_TLS_ENABLED=true' });
          }
          // The signer process itself sets SIGNER_TLS_CERT_FILE (server side);
          // API/worker are clients and need a client cert + key + CA bundle.
          if (!data.SIGNER_TLS_CERT_FILE && (!data.SIGNER_TLS_CLIENT_CERT_FILE || !data.SIGNER_TLS_CLIENT_KEY_FILE || !data.SIGNER_TLS_CA_FILE)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SIGNER_TLS_CLIENT_CERT_FILE'], message: 'SIGNER_TLS_ENABLED=true requires SIGNER_TLS_CLIENT_CERT_FILE, SIGNER_TLS_CLIENT_KEY_FILE and SIGNER_TLS_CA_FILE' });
          }
        }
        // Keys live in the signer process; API master secret optional when remote derive is used.
      }
    }
    if (data.PLATFORM_FEE_ADDRESSES_JSON) {
      try {
        const parsed = JSON.parse(data.PLATFORM_FEE_ADDRESSES_JSON) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        const validNetworks = ['BITCOIN', 'ETHEREUM', 'TRON', 'SOLANA', 'BSC', 'SEPOLIA', 'XRP', 'MONERO', 'SOLANA_DEVNET'];
        for (const [k, v] of Object.entries(parsed)) {
          if (!validNetworks.includes(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PLATFORM_FEE_ADDRESSES_JSON'], message: 'Unknown network key in PLATFORM_FEE_ADDRESSES_JSON: ' + k });
          if (typeof v !== 'string' || v.length < 10) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PLATFORM_FEE_ADDRESSES_JSON'], message: 'PLATFORM_FEE_ADDRESSES_JSON[' + k + '] must be a native address string' });
        }
      } catch (e) {
        if (e instanceof z.ZodError) throw e;
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PLATFORM_FEE_ADDRESSES_JSON'], message: 'PLATFORM_FEE_ADDRESSES_JSON must be a JSON object mapping network -> address' });
      }
    }
    for (const field of ['ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON', 'ALCHEMY_WEBHOOK_IDS_JSON'] as const) {
      const raw = data[field];
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        for (const [k, v] of Object.entries(parsed)) {
          if (!k || typeof v !== 'string' || !v) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: field + ' must map non-empty string keys to non-empty string values' });
        }
      } catch (e) {
        if (e instanceof z.ZodError) throw e;
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: field + ' must be a JSON object of string -> string' });
      }
    }
    if (data.RATE_LIMIT_MONEY_MAX >= data.RATE_LIMIT_MAX) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['RATE_LIMIT_MONEY_MAX'], message: 'RATE_LIMIT_MONEY_MAX must be tighter than RATE_LIMIT_MAX' });
    }
    for (const [field, val] of [['WITHDRAWAL_TX_LIMIT', data.WITHDRAWAL_TX_LIMIT], ['WITHDRAWAL_DAILY_LIMIT', data.WITHDRAWAL_DAILY_LIMIT], ['WITHDRAWAL_TX_LIMIT_USD', data.WITHDRAWAL_TX_LIMIT_USD], ['WITHDRAWAL_DAILY_LIMIT_USD', data.WITHDRAWAL_DAILY_LIMIT_USD]] as const) {
      if (!/^\d+(\.\d{1,18})?$/.test(val) || !/^[1-9]/.test(val)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: field + ' must be a positive decimal string' });
      }
    }
    if (parseDecimalSafe(data.WITHDRAWAL_TX_LIMIT_USD) > parseDecimalSafe(data.WITHDRAWAL_DAILY_LIMIT_USD)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['WITHDRAWAL_TX_LIMIT_USD'], message: 'WITHDRAWAL_TX_LIMIT_USD must be <= WITHDRAWAL_DAILY_LIMIT_USD' });
    }
    // A single shared Solana RPC URL for both networks is the double-credit
    // bug: same derived addresses + signatures, one cluster's tx verifying
    // as both. Refuse a config where both point at the same URL (trailing
    // slash normalised); genesis pinning in verifySolana/signer is defence
    // in depth on top of this, not a substitute for separate URLs.
    const solMain = (data.SOLANA_RPC_URL || '').trim().replace(/\/+$/, '');
    const solDev = (data.SOLANA_DEVNET_RPC_URL || '').trim().replace(/\/+$/, '');
    if (solMain && solDev && solMain === solDev) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SOLANA_DEVNET_RPC_URL'], message: 'SOLANA_RPC_URL and SOLANA_DEVNET_RPC_URL must differ: SOLANA and SOLANA_DEVNET share derived addresses and signatures, so one RPC URL lets a single-cluster tx credit on both networks (devnet SOL minted as mainnet SOLANA)' });
    }
    // Same guard for the QuickNode pair (and cross-pairs): one QuickNode
    // endpoint pasted for both clusters would serve both networks from a
    // single cluster. Runtime back-stop: solanaRpcUrlsCollide() in networks.ts
    // unions every provider URL (explicit + Alchemy + QuickNode) per network.
    const qnMain = (data.QUICKNODE_RPC_URL_SOLANA || '').trim().replace(/\/+$/, '');
    const qnDev = (data.QUICKNODE_RPC_URL_SOLANA_DEVNET || '').trim().replace(/\/+$/, '');
    if (qnMain && qnDev && qnMain === qnDev) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['QUICKNODE_RPC_URL_SOLANA_DEVNET'], message: 'QUICKNODE_RPC_URL_SOLANA and QUICKNODE_RPC_URL_SOLANA_DEVNET must differ (separate QuickNode endpoints per Solana cluster; one shared endpoint lets a single-cluster tx credit on both networks)' });
    }
    if (qnMain && solDev && qnMain === solDev) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['QUICKNODE_RPC_URL_SOLANA'], message: 'QUICKNODE_RPC_URL_SOLANA must differ from SOLANA_DEVNET_RPC_URL (different clusters)' });
    }
    if (qnDev && solMain && qnDev === solMain) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['QUICKNODE_RPC_URL_SOLANA_DEVNET'], message: 'QUICKNODE_RPC_URL_SOLANA_DEVNET must differ from SOLANA_RPC_URL (different clusters)' });
    }
    if (data.JWT_ACCESS_SECRET === data.JWT_REFRESH_SECRET) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['JWT_REFRESH_SECRET'], message: 'JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET' });
    }
    const origins = data.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);
    if (origins.includes('*')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['CORS_ORIGIN'], message: 'CORS_ORIGIN must be an explicit allow-list, not "*"' });
    }
    if (data.NODE_ENV === 'production') {
      for (const origin of origins) {
        if (origin.startsWith('http://') && !/localhost|127\.0\.0\.1/.test(origin)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['CORS_ORIGIN'], message: 'CORS_ORIGIN "' + origin + '" must use HTTPS in production' });
        }
      }
      if (data.SEED_ON_START) {
        if (!data.SEED_ADMIN_EMAIL || !data.SEED_ADMIN_PASSWORD) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SEED_ADMIN_PASSWORD'], message: 'SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required when SEED_ON_START=true' });
        } else {
          const parsed = passwordPolicy.safeParse(data.SEED_ADMIN_PASSWORD);
          if (!parsed.success) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SEED_ADMIN_PASSWORD'], message: 'SEED_ADMIN_PASSWORD is too weak: ' + parsed.error.issues.map((i) => i.message).join('; ') });
          }
          if (isPlaceholder(data.SEED_ADMIN_PASSWORD)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SEED_ADMIN_PASSWORD'], message: 'SEED_ADMIN_PASSWORD must not be a placeholder' });
          }
        }
      }
    }
  });

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const summary = parsed.error.issues.map((i) => '  - ' + (i.path.join('.') || '(root)') + ': ' + i.message);
  console.error(['Invalid environment variables:', ...summary].join('\n'));
  process.exit(1);
}

export const env = parsed.data;
export type Env = z.infer<typeof envSchema>;
export const corsOrigins: string[] = env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);
export const swaggerEnabled = env.ENABLE_SWAGGER || env.NODE_ENV !== 'production';
