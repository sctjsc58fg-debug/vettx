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
- [ ] KYC/AML provider hooked into `User.kycStatus` before handling fiat/crypto value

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

**RPC watcher:** with `CHAIN_PROVIDER=real`, `DepositWatcher` polls EVM Transfer logs/native scans, Solana signatures, BTC Esplora txs, XRP account_tx and XMR wallet transfers, enqueues `DEPOSIT_SCAN_TRANSFER` jobs, and `handleScanTransfer` re-verifies via `ChainService` before crediting (dedupe: unique ledger idempotency keys). Amount-tier matching (`src/utils/tierMatch.ts`): exact-amount order intents (e.g. $10/$100/$1000) win over top-ups on the shared address. Withdrawals enqueue `BROADCAST_WITHDRAWAL` jobs (retry/dead-letter via job worker); the batch endpoint broadcasts each withdrawal from its owner's wallet when signing is enabled.

**Custodial fixed-denomination pool (stage 4, optional, off by default):** a platform-internal privacy pool — NOT a trustless mixer. There are no ZK proofs, circuits, Merkle-tree contracts, or relayers; the platform custodies the shared hot-wallet keys, and deposits/payouts only ever happen in exact fixed denominations (ETH 0.01/0.1/1, stables $10/$100/$1000, BTC 0.001/0.01/0.1, SOL/XMR 0.1/1/10, BNB 0.01/0.1/1, XRP 10/100/1000 — see `src/config/networks.ts`). Everyone deposits to one shared pool address per network+asset and every payout originates from that same hot wallet, so on-chain payouts never come from a depositor's personal address. Each verified deposit (or fund-from-balance) mints a shielded internal note (`PoolNote`, commitment hash, encrypted staff-only audit link); spending a note queues exactly one fixed-denomination payout to a fresh address. Payouts wait for an epoch (`MIXER_MIN_EPOCH_NOTES` + `MIXER_MIN_DELAY_SEC`), then broadcast shuffled, one tx per payout, via `BROADCAST_POOL_PAYOUT` jobs (`MixerBatch` epochs, staff `GET/POST /api/escrow/admin/pool/{epochs,settle-epoch}` or auto-trigger). Enable with `MIXER_ENABLED=true`; real payouts sign only via `signer.ts` when `SIGNER_ENABLED=true` + `CHAIN_PROVIDER=real` (broadcast requires SIGNER_ENABLED=true; no synthetic pool tx hashes). User APIs never expose deposit<->payout links; addresses are screened (`ADDRESS_BLOCKLIST`) before minting/broadcast. **Before handling real funds: complete legal review and prefer KMS/HSM for keys** — this pool improves on-chain unlinkability vs personal addresses but the platform can always link notes internally.

**Verify stage 3:** `node --test tests/` (33) | `npx tsx scripts/signing-live-test.mts` (live derivation + Sepolia/Solana/BTC/XRP address proofs; broadcast leg runs when the derived Sepolia wallet is faucet-funded — faucets are CAPTCHA-gated, fund the derived seller Sepolia address (printed by the test) from a Sepolia faucet to exercise it).

## Escrow model (seller-funded, custodial addresses — no smart contracts)

The platform tracks the order and verifies crypto deposits. Fiat is arranged **off-platform** between buyer and seller.

1. **Start** — Buyer creates an order; seller accepts (`ACCEPTED`). Seller calls escrow setup with network, asset, amount, and buyer payout address. Terms are snapshotted; status → `AWAITING_DEPOSIT`. A platform-derived deposit address is issued for the seller.
2. **Lock crypto** — Seller deposits crypto to that address (or funds from a preloaded balance). The server verifies the tx via the configured chain provider (e.g. Sepolia RPC), waits for required confirmations, writes an idempotent ledger entry, and moves the order to `CRYPTO_LOCKED`. Funds at the deposit address **are** the hold — there is no on-chain escrow contract.
3. **Pay fiat** — Buyer sends fiat directly to the seller outside the platform, then marks fiat sent (`FIAT_SENT`). Seller confirms receipt.
4. **Release** — Seller confirmation triggers a real on-chain payout from the seller deposit keys to the buyer’s registered address, less any configured fee (`SIGNER_ENABLED=true` required). Listing becomes `SOLD`; order → `RELEASED` → `COMPLETED`.
5. **Disputes** — Either party can open a dispute before completion. Staff resolve with `outcome`: `RELEASE_TO_BUYER`, `REFUND_TO_SELLER` (ledger unlock; crypto already on seller address), or `CANCEL`. Locked funds cannot be cancelled through the ordinary cancel flow.

**Signing:** local env-derived keys (`WALLET_MASTER_SECRET` / `WALLET_MNEMONIC`) when `SIGNER_ENABLED=true`. No synthetic `mock_*` tx hashes — test on **Sepolia** (or other testnets) with real RPC + funded deposit addresses. KMS remains optional for a later hardening pass.

**Mixer (pool):** the built-in custodial fixed-denomination pool remains available when `MIXER_ENABLED=true` (unchanged).

**Still limited:** TRON/SPL-token sends fail-closed; BTC needs Esplora UTXO API for full UTXO selection; optional later: KMS/HSM, Redis discussion store, hot-wallet sweeps/limits.

## Multi-instance: Redis + worker (Part 3-5)

`docker compose up -d --build` now also starts `redis` (discussion store content, `@fastify/rate-limit`
Redis store, BullMQ transport) and a dedicated `worker` service (`PROCESS_ROLE=worker`,
`node dist/worker.js`) consuming queues `deposits` / `escrow-release` / `reconcile` / `pool`.
API runs with `PROCESS_ROLE=api` (HTTP only, enqueues jobs). Postgres `BackgroundJob` remains the
durable source of truth, claimed atomically per row, so replicas/workers never double-process.

- API-only (single instance, back-compat): set `REDIS_URL=` empty and `PROCESS_ROLE=all` � in-memory
  discussion, in-memory rate limits, in-process job loops.
- API + worker locally: `docker compose up -d --build` (defaults above), scale the worker with
  `docker compose up -d --scale worker=2`.

See `AUDIT.md` for the per-network support table (token pairs remain FAIL-CLOSED) and
`docs/ops-fees-and-stuck-txs.md` for fee-cap (EVM/BTC), underpayment, and stuck-tx playbooks.
New env vars: `REDIS_URL`, `DISCUSSION_STORE`, `DISCUSSION_TTL_SEC`, `PROCESS_ROLE`, `JOB_QUEUE`,
`WORKER_CONCURRENCY`, `EVM_MAX_FEE_GWEI`, `EVM_MAX_PRIORITY_GWEI`, `EVM_GAS_BUFFER_PCT`,
`BTC_MAX_FEE_SAT_VBYTE`, `TOTP_STEP_UP_ON_RELEASE` (see `.env.example`).

> **Update (native-only):** token assets (ERC-20/TRC-20/SPL) are unsupported everywhere � custody is native currencies only (BTC, ETH, BNB, TRX, SOL, XRP, XMR). The mixer/pool is a builtin always-on feature (native denominations only). Platform profit is 1% (hard cap 2%) charged once at release and broadcast to the hardcoded platform fee wallet per network (`PLATFORM_FEE_ADDRESSES_JSON` in `.env`; releases fail closed if unset for that network). Cancelling an unfinished locked order returns the locked crypto to the seller. BTC deposits credit only outputs paying our exact address; XMR deposits are detected/verified via monero-wallet-rpc with a unique subaddress per user. See `AUDIT.md` follow-up section.
