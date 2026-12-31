
/**
 * Pure decision table for re-driving a CONFIRMING deposit intent.
 *
 * A deposit seen below the confirmation threshold is parked CONFIRMING and
 * the watcher block cursor moves past its block, so the ONLY durable record
 * of the deposit is the DepositIntent row itself (status + txHash). The
 * reconciler/worker must therefore re-verify the tx from the DB row on a
 * schedule — never from the cursor — and credit it the moment it crosses
 * the threshold.
 *
 * Invariants (fail closed on uncertainty, never strand a valid deposit):
 *  - verified & confirmations >= required  -> credit (regardless of age)
 *  - verified & confirmations <  required  -> keep CONFIRMING (refresh)
 *  - tx definitively missing/reverted AND older than the per-network
 *    confirming timeout                     -> FAILED (terminal)
 *  - tx missing but younger than timeout    -> keep CONFIRMING (reorg blips
 *                                               and RPC propagation lag heal)
 *  - RPC outage / unknown verifier error    -> skip this sweep, keep
 *                                               CONFIRMING; NEVER fail a
 *                                               deposit on an outage.
 */
export type ConfirmingVerifyOutcome = 'ok' | 'rpc-outage' | 'missing' | 'unknown';
export type ConfirmingDecision = 'credit' | 'keep-confirming' | 'fail' | 'keep';

export function decideConfirmingRedrive(a: {
  verified: ConfirmingVerifyOutcome;
  confirmations: number;
  required: number;
  ageMinutes: number;
  timeoutMinutes: number;
}): ConfirmingDecision {
  if (a.verified === 'ok') {
    return a.confirmations >= a.required ? 'credit' : 'keep-confirming';
  }
  if (a.verified === 'missing' && a.ageMinutes >= a.timeoutMinutes) return 'fail';
  // rpc-outage, unknown, or a recently-missing tx: uncertainty or a young
  // reorg blip. Keep the row CONFIRMING and revisit next sweep.
  return 'keep';
}

/** Classify a verifyTx() failure: outage (retry) vs definitive on-chain absence. */
export function classifyVerifyFailure(e: unknown): 'rpc-outage' | 'missing' | 'unknown' {
  const err = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (err && (String(err.code ?? '') === 'RPC_ERROR' || String(err.name ?? '') === 'RpcOutageError' || /^RPC_ERROR:/.test(String(err.message ?? '')))) {
    return 'rpc-outage';
  }
  const msg = String(err?.message ?? e ?? '');
  // HTTP/transport wording wins over "not found" substrings: an outage
  // message that merely mentions a lookup ("RPC HTTP 429 on /tx/... not
  // found path") must never be read as on-chain absence.
  if (/\bRPC\b|HTTP \d{3}|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket|timeout|rate.?limit|too many requests/i.test(msg)) return 'rpc-outage';
  if (/not found|reverted|no longer|did not succeed|failed on-chain|double-spend|not.*validated/i.test(msg)) return 'missing';
  return 'unknown';
}
