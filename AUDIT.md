# Audit Report — Network/fee support, multi-instance reliability, 2FA

_Date: 2026-12-29 · Scope: src/config/networks.ts, src/config/env.ts, src/utils/signer.ts,
src/signer/chains.ts + server.ts, src/services/{wallet,chain,watcher,escrow,job,discussion,pool}.service.ts,
src/middleware/*, src/app.ts, src/validators/escrow.ts, docker-compose.yml, package.json.
Signing path detected in repo: **separate in-repo signer process** (`src/signer/server.ts`, HTTP + shared
secret, `SIGNER_ENABLED/SIGNER_URL`). No KMS/HSM exists in code (`src/utils/kmsSigner.ts` is a fail-closed
interface stub only); none was invented here — the signer process remains the custody boundary._

## Part 1 — Network support table

`NETWORK_ASSETS` (networks.ts) claims more pairs than the signer can send. Sends are **native-only**
(`src/signer/chains.ts:isNativePair`, `src/utils/signer.ts:NATIVE`); non-native pairs are rejected with
clear `UNSUPPORTED` errors at broadcast time. Deposit *detection/verification* for tokens is incomplete
(see Notes), so token pairs below are **PARTIAL / FAIL-CLOSED for release**: an order can be set up and
(depending on chain) a deposit detected, but release broadcast will fail `UNSUPPORTED`. Ops must not
enable token pairs in production until token send+verify are wired end-to-end.

| Network | Asset | Derive | Verify deposit | Send/release | Fees | Status | Notes |
|---|---|---|---|---|---|---|---|
| ETHEREUM | ETH | ✅ HD/Signer | ✅ viem RPC, chainId checked, native only | ✅ viem `sendTransaction`, waits receipt | viem default estimation (no caps before this change) | **FULL** (fee caps added) | No ERC-20. |
| SEPOLIA | ETH | ✅ | ✅ same as ETH | ✅ same | same | **FULL** | Testnet used by Docker suites. |
| BSC | BNB | ✅ | ✅ viem, chainId checked | ✅ viem native | same | **FULL** | No BEP-20. |
| BITCOIN | BTC | ✅ p2wpkh (tb/bc) | ⚠️ Esplora/Core, first-vout only; amount was sats-as-BTC bug → fixed to satoshi→BTC conversion | ✅ Esplora UTXO select + PSBT broadcast | `BTC_FEE_SAT_VBYTE` fixed rate; `BTC_MAX_FEE_SAT_VBYTE` cap added | **PARTIAL** | Verify picks `vout[0]` (may be change/other party); watcher uses Esplora txs. UTXO send is real. |
| SOLANA / SOLANA_DEVNET | SOL | ✅ keypair | ✅ system-transfer instructions only | ✅ `SystemProgram.transfer`, confirm | lamports fee via RPC | **FULL (native)** | No SPL. |
| SOLANA(_DEVNET) | USDT, USDC | ✅ (SOL address reused) | ❌ SPL not parsed ("requires mint config") | ❌ signer `UNSUPPORTED` | — | **FAIL-CLOSED** | Claimed in `NETWORK_ASSETS`/pool denominations. Deposits of SPL will not verify; releases rejected. |
| TRON | TRX | ✅ | ⚠️ native TransferContract only; asset was mislabelled `USDT` → fixed to `TRX`, non-native contracts rejected | ✅ createtransaction→sign→broadcast | node feeLimit default | **PARTIAL** | Real send path exists; TRC-20 verify/send absent. |
| TRON | USDT (TRC-20) | ✅ address reused | ❌ TriggerSmartContract TRC-20 transfers not parsed | ❌ signer `UNSUPPORTED` | — | **FAIL-CLOSED** | Old verify returned `asset:USDT` for native TRX txs — asset confusion risk, fixed. |
| XRP | XRP | ✅ | ✅ xrpl RPC `tx`, delivered amount | ✅ xrpl `autofill` Payment | network fee via autofill | **PARTIAL** | Send is real; only altnet/testnet commonly configured. |
| MONERO | XMR | ⚠️ external `monero-wallet-rpc get_address(index)` only | ⚠️ daemon/wallet `get_tx_info` best-effort, `to` often empty | ⚠️ wallet-RPC `transfer` (external wallet, priority 0) | wallet default | **PARTIAL** | No derivations in-process; requires external wallet RPC. Amounts atomic 1e12 handled. |
| (any) | ADA/OTHER | ❌ | ❌ | ❌ `UNSUPPORTED` | — | **FAIL-CLOSED** | Schema enums only. |

Explorer URLs: present for all networks (`explorerTxUrl`). Derivation: deterministic HD (master secret/
mnemonic in signer process) except XMR (wallet-RPC subaddress index).

### Other audit findings

- **Fees:** EVM sends relied on viem defaults with no spike cap and no explicit gas limit buffer.
  BTC used fixed `BTC_FEE_SAT_VBYTE` with no max cap. → Part 2 fixes.
- **Underpayment:** deposit path already credits **received** only and marks intent `UNDERPAID`
  without locking full amount (escrow.service `processVerifiedDeposit`). Confirmed; error/reason strings
  retained (`failureReason: underpayment: received X expected Y`).
- **Stuck tx:** claim-first broadcast existed for withdrawals, but reconciliation marked stuck
  `BROADCAST` rows FAILED **without reversing the ledger debit**, and release-claim broadcast failure
  stranded orders in `RELEASED` with no recovery. → Part 2/6 fixes.
- **TOTP step-up:** payout-address registration verified codes, but **withdrawal ignored `totpCode`**
  (only checked enrollment), and seller `confirmFiatReceived` had no step-up. → Part 7 fixes.
- **Velocity/audit/serialization:** `WalletAccount.dailyWithdrawn/txLimit` columns and `AuditLog`
  exist in schema, but current `escrow.service.ts` did not enforce velocity caps, write audit rows, or
  retry Serializable conflicts (40001/P2034 surfaced as errors under concurrency). → re-implemented.
- **Single-instance:** discussion = in-memory Map (lost on restart, per-replica divergent);
  `@fastify/rate-limit` default in-memory store; signer idempotency = in-memory Map (documented
  limitation; DB ledger claim + signer correlationId still prevent double-broadcast within signer
  uptime, and a signer restart can re-broadcast only if the DB claim was rolled back — see Risks);
  jobs = DB `BackgroundJob` + in-process `setInterval` in the API process. → Parts 3–5 fixes (Redis
  discussion, Redis rate-limit store, BullMQ worker w/ DB as source of truth).
- **Listing update bug (found by security suite):** Zod v4 `.partial()` preserved field defaults, so
  every `PATCH /api/listings/:id` silently injected `status=DRAFT`, unpublishing listings. Fixed with
  an explicit optional-fields update schema (also `categoryId` was wrongly required).
- **No mock hashes on money paths:** signer/wallet reject `mock_*` txHashes; `CHAIN_PROVIDER` is
  literal `'real'`. Held. Custodial lock id `custodial_lock_<orderId>`/`balance_lock_<orderId>` are
  ledger refs, not broadcast hashes.

## What was implemented (by priority)

1. **Redis discussion store + Redis rate-limit** (Parts 3, 5) — `ioredis`; `DISCUSSION_STORE`.
2. **BullMQ worker** (Part 4) — queues `deposits`, `escrow-release`, `reconcile`, `pool`;
   dedicated `worker` compose service (`PROCESS_ROLE=worker`); DB `BackgroundJob` remains the durable
   source of truth (BullMQ is a wake-up/transport layer; workers claim rows atomically in Postgres,
   so multi-instance processing is safe with or without Redis).
3. **Fee caps + stuck/underpay playbook** (Part 2) — `docs/ops-fees-and-stuck-txs.md`.
4. **TOTP step-up** (Part 7) — payout address, withdrawal, seller release (`confirmFiatReceived`),
   staff dispute-release/settle when staff has TOTP enabled.
5. **Auto-release failure recovery + tests** (Part 6) — claim rollback to `FIAT_SENT`/`DISPUTED`
   with ledger reversals after signer-idempotent retries/discovery; new Docker dynamic tests.
6. **Fail-closed clarity** (Part 1) — TRON verify asset fix, BTC amount fix, `UNSUPPORTED` errors.

## Remaining risks / PARTIAL items

- Token pairs (SOL SPL USDT/USDC, TRON TRC-20 USDT) and MONERO/BTC-verify heuristics remain
  PARTIAL/FAIL-CLOSED per table. Do not list them ma
...[truncated 1517 chars]
---

## Update 2026-12-29 (follow-up): native-only custody, always-on mixer, real platform profit

Supersedes the token rows above:

- **Tokens removed.** Custody is native currencies only: `NETWORK_ASSETS` is now
  BITCOIN/BTC, ETHEREUM+SEPOLIA/ETH, BSC/BNB, TRON/TRX, SOLANA(_DEVNET)/SOL, XRP/XRP, MONERO/XMR.
  TRON/USDT, SOL SPL USDT/USDC, ERC-20 etc. are rejected with clear `UNSUPPORTED` errors at
  every entry point (top-up, setup, payout, withdrawal, pool). `TOKEN_CONTRACTS_JSON` and token
  discovery branches were deleted; listing `asset` is restricted to native assets.
- **Mixer is builtin/always-on.** `MIXER_ENABLED` env gate removed; pool endpoints always work
  (native denominations only).
- **Platform profit is real.** Fee is 1% by default, hard-bounded 100..200 bps, charged ONCE at
  release and broadcast from the seller wallet to the hardcoded per-network platform fee wallet
  (`PLATFORM_FEE_ADDRESSES_JSON`, e.g. `{"SEPOLIA":"0x..."}` in `.env`). Releases fail closed
  before any ledger claim if no valid fee wallet is configured for the network. The fee send uses
  signer correlation `order_fee_<orderId>`; if it fails after the payout landed, reconciliation
  retries it idempotently. The old double fee (charged at deposit-lock in ledger only) was removed.
- **Unfinished/cancelled orders refund the seller.** Cancelling a CRYPTO_LOCKED/FIAT_SENT order
  unlocks the locked amount back to the seller available balance (idempotent
  `cancel-refund:<orderId>`, audit `ORDER_CANCELLED_REFUND`); funds never left the seller
  custodial address, so no broadcast/fee. DISPUTED orders still require staff resolution.
- **BTC detection (reliable).** Watcher computes per-address net (outputs paying our address
  minus inputs spending from it) via Esplora; verification sums ONLY outputs paying the expected
  deposit address (multi-output payment+change safe), for both Esplora and Core RPC paths.
- **XMR detection (reliable).** Verification and scanning go through monero-wallet-rpc only
  (`get_transfer_by_txid` / `get_transfers in`), which decrypts amount+subaddress; the daemon
  fallback (cannot determine recipient/amount) was removed and double-spends are rejected.
  Each user now gets a unique allocated XMR subaddress index, so the destination attributes
  the deposit to exactly one account.
- **Attribution when amounts collide.** Destination addresses are per-user (HD-derived; XMR
  subaddress above), so different accounts never share a receiving address. Within one seller,
  intents bind to the exact deposit-address row + amount + earliest-expiry FIFO; equal-amount
  credits are fungible and txHash/ledger uniqueness prevents double-credit. Pool deposits to the
  shared pool address match exact denominations FIFO (fungible by design).
- **EVM watcher** now scans block transactions for native transfers to our addresses (native
  transfers emit no logs; the old log scan could not detect them), bounded per tick.
---

## Follow-up (2026-12-29) — money-safety fixes, dynamically verified in Docker

Scope: signer double-pay/token risks, three money-trapping/crediting bugs, settlement bypasses, dead-code removal.

### Fixed

1. **Signer idempotency (durable).** Broadcasts are claimed in Postgres (`SignerBroadcast` model + migration `20261229000000_signer_broadcast_outbox`) *before* broadcast, bound to a payload hash; replays return the stored completion or 409 while in-flight, and reuse of a `correlationId` with a different payload returns 409 `CORRELATION_PAYLOAD_MISMATCH`. Every send now requires a stable caller-supplied `correlationId` (wall-clock synthesized IDs removed) with stable IDs `withdrawal_<id>`, `order_release_<orderId>`, `order_fee_<orderId>`, `pool_<payoutId>`.
2. **Signer token/caps.** Constant-time token comparison (`timingSafeEqual`), per-send cap `SIGNER_MAX_SEND_AMOUNT` (default `100000`, over-cap → 400 `AMOUNT_TOO_LARGE`), graceful SIGTERM shutdown.
3. **Dispute refund sign.** `REVERSAL` → `ESCROW_REFUND` credit to seller (was subtracting from the seller).
4. **Reorg reversal.** Only the escrow side is reversed (`ESCROW_REFUND` on `escrow:<orderId>`, counter `reorg:<txHash>`, idempotency `reorg:<orderId>:<txHash>`); seller `available` is unchanged because the original credit+lock already netted it to 0 and the deposit is gone.
5. **Failed withdrawal broadcasts.** `failWithdrawalWithReversal()` marks `FAILED` only from claimed `BROADCAST` without txHash, posts an idempotent `withdrawal-reversal:<id>` credit, restores the daily tally, and audits — used by both `broadcastWithdrawal` and `settleBatch`.
6. **`fundOrderFromBalance`.** Serializable retry with in-transaction balance recheck via `ledgerBalanceBigInt(tx, ...)` (no stale read outside the tx).
7. **Settlement bypasses closed.** Generic `PATCH /api/orders/:id/status` is pre-escrow only (`INTEREST→ACCEPTED/CANCELLED`, `ACCEPTED→CANCELLED`); all money transitions stay in `EscrowService`. Dispute resolution requires explicit `RELEASE_TO_BUYER` or `REFUND_TO_SELLER`; the silent `CANCEL` outcome that stranded locked funds was removed. Mirror test updated (`tests/order-state-machine.test.mjs`).
8. **Dead code removed.** Unused KMS stub (`src/utils/kmsSigner.ts`, KMS env vars in compose/.env.example), `hotAddressForUserAsync`, `tokenDecimals`, `assetToNetworkHint` and their re-exports/imports.

### Dynamic verification (Docker, curl/API responses)

- Full suite `scripts/prod-fixes-dynamic-test.mjs` (Node fetch inside the `api` container + signer checks): **19/19 PASS**. Covers signer bad-token 401, over-cap 400, payload-mismatch 409, generic accept allowed but COMPLETED/CRYPTO_LOCKED/FIAT_SENT/RELEASED rejected 400, dispute missing-outcome 400, dispute refund (seller 90→100), reorg webhook (available unchanged), failed-withdrawal reversal (balance restored), insufficient fund-from-balance 400.
- SQL spot-checks (`scripts/prod-fixes-verify.sql`, `scripts/prod-fixes-verify2.sql`): exactly one escrow-side `ESCROW_REFUND` for the reorg, intent `REORGED`, order `AWAITING_DEPOSIT`, withdrawal-reversal entry present, `SignerBroadcast` rows persisted with statuses/attempts.
- Typecheck passes in the Dockerfile `builder` stage; 40/40 unit tests pass. `npm run lint` currently fails only because the repo has no ESLint flat config (pre-existing).
- Limitation: no Sepolia RPC configured in the test env, so broadcasts fail pre-send (`RPC URL not configured for SEPOLIA`); this proves claim-before-broadcast and pre-broadcast failure reversal, but a successful on-chain broadcast/replay-completed path still needs a live-RPC test.

### Remaining production blockers (not in this change)

- Custody redesign (KMS/HSM) for the master secret/mnemonic; backups/DR; CI.
- Metrics/alerting and audit-log coverage for admin/auth paths; per-account auth throttling.
- Deposit watcher cursor persistence and production reorg handling; pool outbox/reconciler.
- Per-address nonce/UTXO serialization for concurrent sends.
- ESLint flat config (`eslint.config.js`) so `npm run lint` works; token (ERC-20/SPL/TRC-20) send+verify end-to-end (see Part 1).
