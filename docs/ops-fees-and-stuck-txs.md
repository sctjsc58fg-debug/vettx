# Ops playbook — fees, underpayment, stuck transactions

## Fee spike protection (EVM)

- The signer estimates fees via RPC (`eth_feeHistory`-backed viem estimation) and applies a
  **20% gas-limit buffer** (configurable `EVM_GAS_BUFFER_PCT`) instead of any hardcoded low gas limit.
- Caps (signer process env, `0` = disabled):
  - `EVM_MAX_FEE_GWEI` — abort broadcast if estimated `maxFeePerGas` (or legacy `gasPrice`) exceeds it.
  - `EVM_MAX_PRIORITY_GWEI` — abort if estimated priority fee exceeds it. When unset, a conservative
    suggested priority fee (2 gwei) is used for the estimate; the cap check applies to that value too
    only when `EVM_MAX_PRIORITY_GWEI > 0`.
- Abort behaviour: broadcast throws `FEE_TOO_HIGH` **before** signing/sending. Withdrawal → marked
  `FAILED` (+ reconciliation reversal path below); escrow release → claim is rolled back, order
  returns to `FIAT_SENT` (or `DISPUTED`) and the job retries later with backoff. **No tx is sent,
  no funds move.** Wait for fees to fall or raise caps deliberately — never disable caps silently
  during a spike without duty-officer approval.

## BTC fees

- `BTC_FEE_SAT_VBYTE` is the target feerate. `BTC_MAX_FEE_SAT_VBYTE > 0` caps it: if the configured
  rate exceeds the cap the send aborts with `FEE_TOO_HIGH` (same recovery as above). Fees are
  estimated from signed input/output counts at selection time.

## Underpayment

- Deposit verification always credits the **server-verified received amount only**.
- If `received < expected`: intent → `UNDERPAID` with `failureReason="underpayment: received X expected Y"`;
  the order is **not** locked for the full amount and no `ESCROW_LOCK` is written. The seller must
  top up (send the remainder; a second verified deposit is matched as its own intent/payment) or the
  order expires. Ops: check `DepositIntent.status/failureReason` + explorer link before touching anything.
- Overpayment (order deposits): credited/locked at received amount; release pays the locked amount.

## Stuck transaction detection

- Interval: worker reconciles every `RECONCILE_INTERVAL_SEC` (default 300s). A withdrawal claimed
  `BROADCAST` with no `txHash` for longer than `RECONCILE_STUCK_MINUTES` (default 5) is stuck.
- Reconciler (never re-broadcasts without checking first):
  1. EVM: scan recent blocks for a matching outgoing transfer from the user wallet
     (`discoverOutgoingTx`). Found → mark `CONFIRMED` with that hash.
  2. Not found → mark `FAILED` and **reverse the ledger debit exactly once**
     (`ESCROW_REFUND` reversal key `withdrawal-reversal:<id>`), restoring the available balance.
- Stale `CONFIRMING` deposit intents (no confirmations progress) → `FAILED` with reason; no credit
  was given, so no ledger change.
- Auto-release: orders in `FIAT_SENT` past `autoReleaseAt` are retried by the worker. If the
  broadcast fails after the ledger claim, the claim is reversed and the order returns to
  `FIAT_SENT` for a later retry (bounded by job `maxAttempts` → `DEAD` + ops alert via logs).

## Manual ops steps

**Do:**
- Wait at least one reconcile interval before intervening on a `BROADCAST` row.
- Check the signer log for the `correlationId` (`order_release_<orderId>`, `send_<userId>_…`) and
  the chain explorer for the derived sender address.
- Retry via the normal job path (`RECONCILE_STUCK` enqueue / restart worker) — idempotency keys
  (`release:<orderId>`, `withdraw:<key>`, `deposit:<network>:<txHash>`) make retries safe.
- Raise fee caps temporarily during sustained spikes only with approval; record it in the audit log.

**Never:**
- Never edit ledger rows or `Withdrawal.status` by hand to force `CONFIRMED`.
- Never re-broadcast manually from the hot wallet for an order/withdrawal that already has a claim
  ledger entry — reconcile/discover first; a manual send can double-pay.
- Never reverse a release claim when a txHash exists on-chain.
- Never reuse a TOTP code: step-up codes are single-use (`totpLastStep` anti-replay).

## Alerts worth wiring

- `BackgroundJob.status=DEAD` count > 0; stuck-`BROADCAST` gauge; `FEE_TOO_HIGH` rate;
  signer `BROADCAST_FAILED`; Redis/BullMQ queue depth (`deposits`, `escrow-release`).
