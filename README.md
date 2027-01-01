# P2P Crypto Marketplace API

Secure, Docker-ready peer-to-peer crypto marketplace backend.
Fastify 5 + Prisma 6 + PostgreSQL 16 + TypeScript (ESM).

> **Security posture:** fail-fast env validation, Argon2id passwords,
> hashed rotating refresh tokens, timing-safe login, strict Zod schemas,
> role/state-machine authorization, no hardcoded secrets, no demo
> accounts in production, non-root read-only container.

## Quick start (Docker)

```bash
# 1. Generate secrets (never commit them)
export POSTGRES_PASSWORD=$(openssl rand -hex 32)
export JWT_ACCESS_SECRET=$(openssl rand -hex 64)
export JWT_REFRESH_SECRET=$(openssl rand -hex 64)
export CORS_ORIGIN=https://your-frontend.example.com

# 2. (Optional) first admin bootstrap
export SEED_ON_START=true
export SEED_ADMIN_EMAIL=admin@your-domain.com
export SEED_ADMIN_PASSWORD='<strong 12+ char password with upper/lower/digit/symbol>'

# 3. Build & run (db + api, api only on 127.0.0.1:3000)
docker compose up --build
curl http://127.0.0.1:3000/health    # {"status":"ok",...}
curl http://127.0.0.1:3000/ready     # DB readiness probe
```

The entrypoint waits for Postgres, runs `prisma migrate deploy`, and
(optionally) seeds the first admin via `scripts/seed-admin.mjs`.
Put a TLS-terminating reverse proxy in front of port 3000 in production
and set `TRUST_PROXY=true` only when you do.


## Docker-only workflow (nothing installed on the host)

All tooling — Node, npm, Prisma CLI, TypeScript, tests — runs **inside Docker**.
You only need Docker Desktop (with WSL2 on Windows) and the `docker` CLI on the host.

### One-time host fix (Windows): WSL2 kernel missing

If `docker ps` says *"Docker Desktop is unable to start"* and
`wsl --status` reports *"The WSL2 kernel file is not found"*, run once
(elevated PowerShell / Command Prompt), then restart Docker Desktop:

```powershell
wsl --update --web-download
wsl --shutdown
# Reopen Docker Desktop and wait for the whale icon to go green.
docker ps   # should list containers without error
```

### Daily commands (all via Docker)

```powershell
# Build + run production stack (db + api on 127.0.0.1:3000)
docker compose up -d --build
docker compose logs -f api
docker compose down

# Dev container (full toolchain, source bind-mounted, deps in a volume)
docker compose --profile dev up -d dev
docker compose --profile dev run --rm dev npm run typecheck
docker compose --profile dev run --rm dev node --test tests/
docker compose --profile dev exec dev sh
```

Open the folder in VS Code and choose *Reopen in Container* to use the
`.devcontainer` automatically — editor, terminal, and debugger all live
inside the `dev` service.

## Local development (no Docker) — **not recommended**; prefer the Docker workflow above.

```bash
cp .env.example .env   # then fill in real secrets
npm install
npx prisma generate
npm run dev            # tsx watch src/server.ts
npm run typecheck
npm test               # pure-logic unit tests (no DB needed)
```

Demo seed data is **dev-only** and requires explicit opt-in:

```bash
SEED_DEMO=true SEED_SELLER_PASSWORD=... SEED_BUYER_PASSWORD=... SEED_ADMIN_PASSWORD=... npm run prisma:seed
```

## Architecture

```
src/
  server.ts            lifecycle, graceful shutdown, listen
  app.ts               Fastify bootstrap: helmet/CORS/compress/rate-limit/JWT/swagger
  config/env.ts        Zod-validated env (fail-fast, secret hygiene rules)
  routes/*.routes.ts   thin route wiring (auth hooks, validation, rate limits)
  controllers/*.ts     request -> service -> response envelope
  services/*.ts        business rules (order state machine, visibility, roles)
  middleware/          authenticate/requireRoles, errorHandler, validate
  validators/*.ts      strict Zod schemas (.strict() rejects smuggled fields)
  utils/               prisma singleton, password (Argon2id), tokens, pagination, email
prisma/schema.prisma   models + composite indexes (pg_trgm text search)
scripts/               docker-entrypoint.sh, seed-admin.mjs (first-admin only)
tests/                 node:test pure-logic tests
```

### Key business rules

- **Listings:** public reads only expose `ACTIVE`; owners/staff can see
  drafts. Users can only create/move listings between `DRAFT`/`ACTIVE`;
  `SOLD`/`ARCHIVED`/`FLAGGED` are system-managed.
- **Orders (state machine):** `INTEREST -> ACCEPTED -> COMPLETED`,
  either party may `CANCELLED` an open order. Terminal states are final.
  Completion atomically marks the listing `SOLD`. Optimistic locking
  prevents concurrent double-transitions.
- **Auth:** 15m HS256 access JWTs (DB re-checked per request so bans/role
  changes apply immediately) + opaque rotating refresh tokens stored
  SHA-256-hashed. Password reset revokes all sessions. Login uses a dummy
  Argon2 verify to equalise timing (anti-enumeration).
- **Admin:** cannot ban admins, cannot demote self or the last admin;
  bans/role changes revoke refresh sessions.

## API summary

| Area | Endpoints |
|---|---|
| Auth | `POST /api/auth/{register,login,refresh,logout,forgot-password,reset-password}`, `GET /api/auth/me` |
| Listings | `GET /api/listings`, `GET /api/listings/:id`, `POST/PATCH/DELETE /api/listings[/:id]`, `POST /api/listings/:id/sold` |
| Orders | `POST /api/orders`, `GET /api/orders[/:id]`, `PATCH /api/orders/:id/status` |
| Messages | `GET/POST /api/messages/conversations[/:id/messages]`, `POST .../read` |
| Admin | `GET /api/admin/categories`, admin: users/categories, moderator+: reports/listings |
| Health | `GET /health` (liveness), `GET /ready` (DB readiness) |

All responses use `{ success, data }` / `{ success: false, error: { code, message } }`.
Swagger UI at `/docs` is served only outside production unless `ENABLE_SWAGGER=true`.

## Hardening checklist for production

- [ ] Real secrets from a secrets manager (never in compose files or git)
- [ ] TLS-terminating proxy in front; `TRUST_PROXY=true`; HTTPS CORS origins
- [ ] `SEED_ON_START=false` after first admin exists; rotate seed password out
- [ ] Real SMTP with TLS (`SMTP_SECURE=true` on 465)
- [ ] Periodic `AuthService.pruneExpiredTokens()` (cron/worker) — keeps token tables small
- [ ] `npm audit` clean; rebuild images for base-image CVE fixes
- [ ] DB backups + PITR; restrict Postgres to the compose network (default)

## Notes / limitations

- This codebase has **no escrow, wallet, or payment integration** — orders
  are trade records between users. Settlement uses custodial deposit addresses
  and signed releases (see wallet.service / signer).
- "No vulnerabilities whatsoever" is not achievable for any real system;
  this build removes the known issues found in audit and follows current
  OWASP/ASVS-aligned defaults. Keep dependencies patched (`npm audit`)
  and review logs/alerts in production.
## Crypto escrow (implemented — mock provider stage)

**Architecture plug-in:** existing routes->controllers->services->Prisma layers; new escrow/wallet/job/discussion services + controller + routes under /api/escrow, strict Zod validators, BigInt money utils, networks config. Legacy orders keep working.

**Custody per network:** BTC = native 2-of-3 multisig; ETH/BSC/TRON tokens = smart-contract escrow vault; SOL = Solana program PDA vault. Deposit addresses are derived from WALLET_MASTER_SECRET (no private keys in DB). Signing via signer.ts (local env keys; KMS optional later). Test with Sepolia / other testnets.

**Deposits/webhooks:** confirmation floors BTC3/ETH12/TRON19/SOL32/BSC15 (env); underpay, wrong network/asset, dust, fee-on-transfer (credit received only) handled; explorer URLs. Webhook: HMAC over ts.rawBody + timestamp tolerance + WebhookEvent dedupe -> 202 + DB BackgroundJob (retry/backoff/DEAD); idempotent credit (ledger key + unique network/txHash); reorg reverses + flags; reconcile expires stale orders.

**State machine:** INTEREST -> ACCEPTED -> AWAITING_PAYMENT_DETAILS -> AWAITING_DEPOSIT -> CRYPTO_LOCKED -> FIAT_SENT -> RELEASED -> COMPLETED; open -> CANCELLED/EXPIRED; non-terminal -> DISPUTED (staff-resolved). Listing SOLD only on release. Snapshot at setup, optimistic lock (status+version), Prisma tx + immutable ledger, BigInt decimal only.

**Payment details:** seller submits structured bank/cash before crypto moves; AES-256-GCM at rest, masked, counterparty-only (staff only in open dispute), auto-redacted on completion; PAN rejected; never via discussion.

**Ephemeral discussion:** one per order (DB structure only: UUID/participants/timestamps/break-glass). Content ONLY in memory behind DiscussionStore (500 msgs/order bound, Redis-ready). Intentionally NOT persisted: content; dispute snapshots structure only; moderator break-glass time-boxed+logged during OPEN dispute; destroyed on resolve/completion. Zero-persistence vs evidence tension flagged in discussion.service.ts.

**Verify:** docker compose up -d --build | docker compose logs -f api | npx tsc --noEmit (dev container) | node --test tests/ | node scripts/escrow-dynamic-test.mjs (live, mock). Health http://localhost:3000/health, docs /docs.


**Preloaded wallet account (stage 2):** sellers (any user) can fund BEFORE any order — `POST /api/escrow/wallet/top-up-intent` returns a real-format deposit address + intent; deposits credit the `WalletAccount` balance (ledger-derived, `GET /api/escrow/wallet/balance`). At order time the seller calls `POST /api/escrow/orders/:id/fund-from-balance` instead of sending crypto on the spot. Withdrawals: `POST/GET /api/escrow/wallet/withdrawals` with a client `idempotencyKey` — claimed in-transaction (unique ledger key + `WalletAccount.version` optimistic lock + in-tx balance recheck) BEFORE any broadcast, so replays/concurrent overspends debit once. Cross-user key reuse is rejected.

**Real addresses + server-side detection (`CHAIN_PROVIDER=real`):** derivation produces real formats — EVM/sepolia via viem, BTC bech32 (tb/bc/bcrt), Solana base58, XRP r-address (Ripple dictionary: `rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz`); Monero via `monero-wallet-rpc get_address` (fail-closed without `XMR_WALLET_RPC_URL`). A browser wallet (wagmi/viem) is UX only: `POST /api/escrow/wallet/claim-deposit` accepts a txHash ONLY (strict schema rejects amounts) and `ChainService` re-reads the tx via server RPC (Sepolia/Ethereum/BSC, Solana/devnet, BTC Esplora/Core, XRP rippled, XMR daemon/wallet) before crediting. Browser RPC claims are never trusted. In mock mode the claim endpoint fails closed (400) — signed webhooks are the only deposit path. Testnets: Sepolia + Solana devnet supported for testing; no real funds in tests.

**Settlement batching (transparent, auditable — NOT an anonymity mixer):** staff can batch pending withdrawals per network/asset via `POST/GET /api/escrow/admin/settlement-batches`. Each batch records total (BigInt sum), item count, member withdrawals, status OPEN→CLOSED→SETTLED and payout hash; inputs/outputs remain traceable on-chain. Re-settling the same withdrawal fails (each settles once).

**Webhook lifecycle fix:** events are deduped on receipt but marked PROCESSED only by the job worker after successful credit — a crash mid-flight no longer loses deposits (jobs retry/dead-letter). Escrow release now claims in-transaction (unique `release:<orderId>` ledger key) BEFORE broadcast, so a retry cannot double-pay.

**Verify stage 2:** `node --test tests/` (27, incl. real address formats + double-spend mirrors) | `node scripts/preload-wallet-dynamic-test.mjs` (live in Docker, mock provider: preload-before-order, fund-from-balance, double-credit, idempotent/concurrent withdrawals, batch settle-once — 32/32) | original `scripts/escrow-dynamic-test.mjs` still 43/43.

**Real signing (stage 3):** `src/utils/signer.ts` signs and broadcasts from each user's HD-derived wallet (BIP39 mnemonic from `WALLET_MNEMONIC`, or derived from `WALLET_MASTER_SECRET`; keys live in env only, never DB). Custody model: one shared deposit address per user/network/asset (index 0); incoming transfers credit the ledger balance, escrow lock-from-balance is an accounting reservation, and release/withdrawal broadcast a real signed transfer from the owner's derived wallet (EVM native+ERC20 via viem, Solana native via @solana/web3.js, XRP via xrpl.js, BTC P2WPKH via bitcoinjs-lib+Esplora UTXOs, XMR via monero-wallet-rpc transfer). Enable with `SIGNER_ENABLED=true` + `CHAIN_PROVIDER=real` + RPC URLs; mock mode never broadcasts. TRON sends remain fail-closed (no verified client wired).

**RPC watcher:** with `CHAIN_PROVIDER=real`, `DepositWatcher` polls EVM Transfer logs/native scans, Solana signatures, BTC Esplora txs, XRP account_tx and XMR wallet transfers, enqueues `DEPOSIT_SCAN_TRANSFER` jobs, and `handleScanTransfer` re-verifies via `ChainService` before crediting (dedupe: unique ledger idempotency keys). Deposit attribution (`src/utils/tierMatch.ts`): an explicit order context (`intendedOrderId`) matches ONLY that order's open intent; otherwise an open order-bound intent whose expected amount equals the received amount exactly wins over plain top-ups, so automatically scanned escrow deposits to a user's deposit address lock escrow (FIFO among same-amount orders) instead of being credited as top-ups. Plain top-up intents accept any amount; pool intents match only their unique tagged exact amount. Withdrawals enqueue `BROADCAST_WITHDRAWAL` jobs (retry/dead-letter via job worker); the batch endpoint broadcasts each withdrawal from its owner's wallet when signing is enabled.

**Custodial fixed-denomination pool (stage 4, optional, off by default):** a platform-internal privacy pool — NOT a trustless mixer. There are no ZK proofs, circuits, Merkle-tree contracts, or relayers; the platform custodies the shared hot-wallet keys, and deposits/payouts only ever happen in exact fixed denominations (ETH 0.01/0.1/1, stables $10/$100/$1000, BTC 0.001/0.01/0.1, SOL/XMR 0.1/1/10, BNB 0.01/0.1/1, XRP 10/100/1000 — see `src/config/networks.ts`). Everyone deposits to one shared pool address per network+asset and every payout originates from that same hot wallet, so on-chain payouts never come from a depositor's personal address. Each verified deposit (or fund-from-balance) mints a shielded internal note (`PoolNote`, commitment hash, encrypted staff-only audit link); spending a note queues exactly one fixed-denomination payout to a fresh address. **Pool value & fees:** notes, sweeps and payouts always carry the EXACT fixed denomination D -- withdrawals receive the full D (never D minus a reserve). Gas is funded by an explicit, disclosed per-note network fee charged ON TOP at entry (`POOL_NETWORK_FEE_<ASSET>`, built-in realistic defaults in `src/utils/money.ts`: BTC 0.00001, ETH/BNB 0.0001, SOL 0.0005, TRX 0.3, XRP 0.001, XMR 0.0001; "0" disables). A direct deposit asks D + fee + tag (tag capped so the ask stays inside D's window; a fee leaving no tag slot fails closed); `fund-from-balance` and each mixed-withdrawal part debit D + fee and sweep exactly D + fee to the shared hot wallet; payouts send D and pay chain gas from the collected fee float, so pooled principal is never spent on gas. Entry failures refund the full original debit (D + fee) and reverse the pool credit by D only. `GAS_RESERVE_*` (Compose defaults lowered to realistic single-leg values) now only affects escrow release payout/fee-leg budgeting. Payouts wait for an epoch (`MIXER_MIN_EPOCH_NOTES` + `MIXER_MIN_DELAY_SEC`), then broadcast shuffled, one tx per payout, via `BROADCAST_POOL_PAYOUT` jobs (`MixerBatch` epochs, staff `GET/POST /api/escrow/admin/pool/{epochs,settle-epoch}` or auto-trigger). Enable with `MIXER_ENABLED=true`; real payouts sign only via `signer.ts` when `SIGNER_ENABLED=true` + `CHAIN_PROVIDER=real` (broadcast requires SIGNER_ENABLED=true; no synthetic pool tx hashes). User APIs never expose deposit<->payout links; addresses are screened (`ADDRESS_BLOCKLIST`) before minting/broadcast. **Before handling real funds: complete legal review and prefer KMS/HSM for keys** — this pool improves on-chain unlinkability vs personal addresses but the platform can always link notes internally.

**Verify stage 3:** `node --test tests/` (33) | `npx tsx scripts/signing-live-test.mts` (live derivation + Sepolia/Solana/BTC/XRP address proofs; broadcast leg runs when the derived Sepolia wallet is faucet-funded — faucets are CAPTCHA-gated, fund the derived seller Sepolia address (printed by the test) from a Sepolia faucet to exercise it).

## Escrow model (seller-funded, custodial addresses — no smart contracts)

The platform tracks the order and verifies crypto deposits. Fiat is arranged **off-platform** between buyer and seller.

1. **Start** — Buyer creates an order; seller accepts (`ACCEPTED`). Seller calls escrow setup with network, asset, amount, and buyer payout address. Terms are snapshotted; status → `AWAITING_DEPOSIT`. A platform-derived deposit address is issued for the seller.
2. **Lock crypto** — Seller deposits crypto to that address (or funds from a preloaded balance). The server verifies the tx via the configured chain provider (e.g. Sepolia RPC), waits for required confirmations, writes an idempotent ledger entry, and moves the order to `CRYPTO_LOCKED`. Funds at the deposit address **are** the hold — there is no on-chain escrow contract.
3. **Pay fiat** — Buyer sends fiat directly to the seller outside the platform, then marks fiat sent (`FIAT_SENT`). Seller confirms receipt.
4. **Release** — Seller confirmation triggers a real on-chain payout from the seller deposit keys to the buyer’s registered address, less any configured fee (`SIGNER_ENABLED=true` required). Listing becomes `SOLD`; order → `RELEASED` → `COMPLETED`.
5. **Disputes** — Either party can open a dispute before completion. Staff resolve with `outcome`: `RELEASE_TO_BUYER` (needs locked funds plus the buyer's fiat proof on record) or `REFUND_TO_SELLER` (locked funds: ledger unlock back to seller available, crypto already on seller address, no broadcast; unfunded/pre-lock dispute: closes the dispute and cancels the order with no ledger movement and no broadcast). The ordinary cancel flow is refused while an order is DISPUTED, so staff resolution is the only way out.

**Signing:** local env-derived keys (`WALLET_MASTER_SECRET` / `WALLET_MNEMONIC`) when `SIGNER_ENABLED=true`. No synthetic `mock_*` tx hashes — test on **Sepolia** (or other testnets) with real RPC + funded deposit addresses. KMS remains optional for a later hardening pass.

**Mixer (pool):** the built-in custodial fixed-denomination pool remains available when `MIXER_ENABLED=true` (unchanged).

**Still limited:** TRON/SPL-token sends fail-closed; BTC needs Esplora UTXO API for full UTXO selection; optional later: KMS/HSM, Redis discussion store, hot-wallet sweeps/limits.

## Multi-instance: Redis + worker (Part 3-5)

`docker compose up -d --build` now also starts `redis` (discussion store content, `@fastify/rate-limit`
Redis store, BullMQ transport) and a dedicated `worker` service (`PROCESS_ROLE=worker`,
`node dist/worker.js`) consuming per-lane, per-chain queues (`submit-<chain>` / `confirm-<chain>`, plus `submit-general` / `confirm-general` for chain-agnostic jobs; see the job-queue section below).
API runs with `PROCESS_ROLE=api` (HTTP only, enqueues jobs). Postgres `BackgroundJob` remains the
durable source of truth, claimed atomically per row, so replicas/workers never double-process.

- Per-account lockout (independent of IP): failed password logins and failed TOTP verifications are counted per account (login keyed by normalized email, TOTP by user id). After ACCOUNT_LOCKOUT_MAX_ATTEMPTS failures inside ACCOUNT_LOCKOUT_WINDOW the account is locked for ACCOUNT_LOCKOUT_DURATION (defaults 5 / 15m / 15m) and rejected with 429 ACCOUNT_LOCKED + Retry-After. State lives in Postgres (AccountLockout) so it is durable across restarts and shared across replicas; a successful attempt clears it.

- API-only (single instance, back-compat): set `REDIS_URL=` empty and `PROCESS_ROLE=all` � in-memory
  discussion, in-memory rate limits, in-process job loops.
- API + worker locally: `docker compose up -d --build` (defaults above), scale the worker with
  `docker compose up -d --scale worker=2`.

See `AUDIT.md` for the per-network support table (token pairs remain FAIL-CLOSED) and
`docs/ops-fees-and-stuck-txs.md` for fee-cap (EVM/BTC), underpayment, and stuck-tx playbooks.
New env vars: `REDIS_URL`, `DISCUSSION_STORE`, `DISCUSSION_TTL_SEC`, `PROCESS_ROLE`, `JOB_QUEUE`,
`WORKER_CONCURRENCY`, `EVM_MAX_FEE_GWEI`, `EVM_MAX_PRIORITY_GWEI`, `EVM_GAS_BUFFER_PCT`,
`BTC_MAX_FEE_SAT_VBYTE`, `TOTP_STEP_UP_ON_RELEASE`, `WITHDRAWAL_MAX_MIXED_PARTS`, `DEPOSIT_SCAN_SHARD_COUNT`, `DEPOSIT_SCAN_SHARD_INDEX`, `WATCHER_LEADER_ELECTION`, `WATCHER_LEADER_TTL_SEC`, `WATCHER_INSTANCE_ID` (see `.env.example`).

> **Update (native-only):** token assets (ERC-20/TRC-20/SPL) are unsupported everywhere � custody is native currencies only (BTC, ETH, BNB, TRX, SOL, XRP, XMR). The mixer/pool is a builtin always-on feature (native denominations only). Platform profit is 1% (hard cap 2%) charged once at release and broadcast to the hardcoded platform fee wallet per network (`PLATFORM_FEE_ADDRESSES_JSON` in `.env`; releases fail closed if unset for that network). Cancelling an unfinished locked order returns the locked crypto to the seller. BTC deposits credit only outputs paying our exact address; XMR deposits are detected/verified via monero-wallet-rpc with a unique subaddress per user. See `AUDIT.md` follow-up section.

## Signer-side transaction authorization, daily limits & mTLS

The signer no longer trusts the API's request: even a compromised API holding the shared token and client certificate cannot ask the signer to drain arbitrary wallets.

- **Two-step send.** The API calls `POST /v1/authorize-send` (bound to the exact `correlationId`, sender, network, asset, amount, destination and index) and receives a short-lived (`SIGNER_AUTH_TTL_SEC`, default 60s, valid 10-600) single-use `authorizationId`. `POST /v1/sign-and-broadcast` requires that id; the signer atomically consumes it and reserves daily spend (Serializable transaction) BEFORE deriving keys/signing. Unknown/reused/expired/mismatched tokens are refused (`AUTHORIZATION_*`), and every policy refusal is a definite no-broadcast error so the API rolls claims back cleanly. A replay of an already-COMPLETED broadcast returns its recorded txHash before token consumption (no new send, no double-spend).
- **Business-record binding.** Every send must match a real pending DB row selected by the `correlationId` prefix:
  - `withdrawal_<id>` - direct (non-mixed) withdrawal owner/network/asset/amount/destination; `mixed` withdrawals are refused on this path.
  - `order_release_<orderId>` - sender = seller, order escrow network/asset, destination = order `buyerPayoutAddress`, amount <= `lockedAmount`.
  - `order_fee_<orderId>` - sender = seller, order network/asset, destination = `PLATFORM_FEE_ADDRESSES_JSON[network]`, amount <= hard 2% ceiling of `lockedAmount`.
  - `pool_sweep_<noteId>` - note owner/network/asset/status, destination = derived shared pool address (`__pool__`, index 0), amount = original note debit (denomination + network fee).
  - `pool_<payoutId>` - from `__pool__`, payout network/asset/toAddress, amount = full fixed denomination, payout status QUEUED/BROADCAST/CONFIRMED.
  Any other `correlationId` or any field mismatch -> `TX_NOT_AUTHORIZED`. The record is re-verified when the token is consumed.
- **Signer-side daily caps** (`SignerDailySpend`, UTC day, independent of API env/config): global per-asset `SIGNER_DAILY_MAX_<ASSET>` (fallback `SIGNER_DAILY_MAX_DEFAULT`) and per-user `SIGNER_DAILY_USER_MAX_<ASSET>` (fallback `SIGNER_DAILY_USER_MAX_DEFAULT`). Built-in defaults: global BTC 0.05 / ETH 1 / BNB 1 / SOL 10 / TRX 5000 / XRP 5000 / XMR 5; per-user BTC 0.02 / ETH 0.5 / BNB 0.5 / SOL 5 / TRX 2000 / XRP 2000 / XMR 2. Unset/invalid values fail closed (0 = nothing spendable). Spend is reserved at broadcast; refunded ONLY on a definite pre-broadcast failure; kept for COMPLETED and UNKNOWN (fail closed).
- **Approval signatures above an auto-approve threshold.** `SIGNER_AUTO_APPROVE_<ASSET>` defaults: BTC 0.01 / ETH 0.1 / BNB 0.1 / SOL 1 / TRX 1000 / XRP 1000 / XMR 1. Larger sends need an Ed25519 approval from a key held OUTSIDE the API. Keygen: `node scripts/signer-approve.mjs keygen --key-id approver-1 --out-private approver.pem` -> put the printed `SIGNER_APPROVER_PUBLIC_KEYS` value on the signer env and keep the private key offline. Approve one specific pending send:
  `node scripts/signer-approve.mjs sign --key-id approver-1 --private-key-file approver.pem --correlation-id withdrawal_<id> --from-user-id <uid> --network SEPOLIA --asset ETH --amount 0.5 --to-address 0x... --authorize`
  The script signs `JSON.stringify({v:1, correlationId, fromUserId, network, asset, amount, toAddress, fromIndex, issuedAt, expiresAt, nonce})`. With `--authorize` it POSTs directly to the signer over mTLS, so run it as an ephemeral compose container - the API container never holds the approver key:
  `docker compose run --rm --no-deps -T --entrypoint node -v "$PWD/keys:/keys:ro" api scripts/signer-approve.mjs sign ... --private-key-file /keys/approver.pem --authorize`
  The API's normal authorize call then reuses that unexpired pre-approved token for the exact same correlationId + payload (never for a different payload). Approval validity must be <= `SIGNER_APPROVAL_MAX_TTL_SEC` (default 300s). If the send fails pre-broadcast, re-approve before retrying. Raise `SIGNER_AUTH_TTL_SEC` (up to 600) if the operator handoff needs longer.
- **mTLS (API/worker <-> signer).** Compose `signer-cert-init` (one-shot) generates a private CA, a server cert (SAN `DNS:signer,DNS:localhost,IP:127.0.0.1`) and a client cert into two separate named volumes: `signer_server_tls` (server key/cert/CA, mounted only on `signer`) and `signer_client_tls` (client key/cert/CA, mounted only on `api`/`worker`). It is idempotent; rotate with `SIGNER_TLS_FORCE_REGENERATE=true docker compose up -d signer-cert-init`. The signer listens HTTPS only (`requestCert` + `rejectUnauthorized`, client cert required) and exits at startup if `SIGNER_TLS_ENABLED=true` but files are missing; API/worker connect with the client cert to `https://signer:8081` and refuse a non-https URL or missing cert files. Env: `SIGNER_TLS_ENABLED` (compose default true); server `SIGNER_TLS_CERT_FILE`/`SIGNER_TLS_KEY_FILE`/`SIGNER_TLS_CA_FILE`/`SIGNER_TLS_CLIENT_CERT_REQUIRED`; client `SIGNER_TLS_CLIENT_CERT_FILE`/`SIGNER_TLS_CLIENT_KEY_FILE`/`SIGNER_TLS_CA_FILE`/`SIGNER_TLS_SERVER_NAME`. For bare local development without Docker set `SIGNER_TLS_ENABLED=false` and an `http://` URL.
- **Tests:** `node --test tests/` includes `tests/signer-authz.test.mjs` (static invariants). Behavioral checks (record binding, approval valid/expired/tampered, single-use tokens, per-user/global caps, rollback, refunds, completed replay) run in the dev container: `docker compose --profile dev run --rm --no-deps -T dev sh tests/run-signer-authz.sh` (uses an isolated `signer_authz_test` schema and drops it afterwards).

## Performance & reliability hardening

- **Signer rate limits per endpoint.** Each signer route has its own bucket (per client identity): `SIGNER_RATE_LIMIT_DERIVE_MAX` (600/min, default), `SIGNER_RATE_LIMIT_AUTHORIZE_MAX` (300/min), `SIGNER_RATE_LIMIT_BROADCAST_MAX` (120/min), `SIGNER_RATE_LIMIT_LOOKUP_MAX` (600/min), `SIGNER_RATE_LIMIT_RESOLVE_MAX` (60/min), with window `SIGNER_RATE_LIMIT_WINDOW` (default `1 minute`). A burst on one route no longer starves the others; `/health` is not rate limited. The old global `SIGNER_RATE_LIMIT_MAX` is unused.
- **No global Prisma calls inside transactions.** Interactive `$transaction` callbacks only use the transaction client (`tx`), including privacy settings reads (`getPrivacySettingsWith(tx, ...)`). A static test AST-scans every `$transaction` callback and fails on `prisma.` or the global `getPrivacySettings(`.
- **Balance table (`LedgerBalance`).** Account balances are stored per `(account, asset, network)` and updated in the same transaction as the ledger insert (atomic `balance = balance + delta`). A missing row is seeded from the ledger SUM (which already includes this transaction's row) and concurrent inserts are merged with `INSERT ... ON CONFLICT DO UPDATE`, so the balance table always equals the legacy ledger SUM. Reads fall back to the ledger SUM only if no row exists yet (existing data is backfilled by migration `20270101020000_ledger_balance`).
- **Mixed withdrawal cap + batching.** `WITHDRAWAL_MAX_MIXED_PARTS` (1..1000, default 50) caps how many pool notes one mixed withdrawal may split into; the check runs before any DB write (over-cap requests fail with `too many mixed parts`). Notes, ledger rows and balance deltas are inserted in batch (one `createMany` each) instead of per part.
- **Job lanes + per-chain queues.** Background jobs carry `lane` (`submit` = broadcasting/sends, `confirm` = deposit/top-up confirmation) and `network`. Queues are `submit-<chain>`/`confirm-<chain>` (EVM/Solana/BTC/TRON/XRP/Monero, plus `-general` for chain-agnostic jobs). Workers claim only their lane/chain, so a slow chain or confirmation sweep can no longer block sends on other chains. `payload.network` and liquidity-pool payout jobs are requeued with their network. Migration `20270101030000_job_lane_chain` backfills existing jobs.
- **Per-source-address send serialization.** The signer serializes `signAndBroadcast` per `(network, sourceAddress)` in-process (`src/signer/senderQueue.ts`), so concurrent sends from the same wallet keep nonce/UTXO order; different source addresses still run in parallel. Failed sends release the key. This assumes a single active signer process.
- **Deposit watcher scaling.** Stale `PENDING` deposit intents are expired at the start of every scan tick (`failureReason: deposit window expired without a detected payment`). Scanning can be sharded across replicas with `DEPOSIT_SCAN_SHARD_COUNT` / `DEPOSIT_SCAN_SHARD_INDEX`: each replica owns the addresses whose `sha256(network:address)` hash maps to its index, with per-shard cursors, so the union of replicas covers every address exactly once. Only the shard leader runs scan ticks (`WatcherLeader` lease in Postgres, `WATCHER_LEADER_TTL_SEC` default 300s, acquired atomically, taken over after expiry, released on graceful shutdown). A DB error fails closed (tick skipped). Migration `20270101040000_watcher_leader` creates the lease table.
- **Tests:** `tests/perf-reliability-db.test.mjs`, `tests/perf-reliability-queues.test.mjs` and `tests/perf-reliability-watcher.test.mjs` cover these invariants statically; the behavioral withdrawal suite (`tests/run-withdrawal-idempotency.sh`) additionally verifies batched multi-part withdrawals, the part cap and balance-table/ledger equality.
