/**
 * API-side classification of errors that POSITIVELY prove no broadcast happened
 * (validation refusal, signer ceiling, invalid address, insufficient funds at
 * sign time, signer disabled/not configured). Everything else -- timeouts,
 * connection resets, generic BROADCAST_FAILED, in-flight conflicts -- is
 * UNKNOWN: the tx may have landed, so callers must not reverse/roll back on it.
 *
 * The signer keeps its own independent copy of the code list
 * (src/signer/idempotency.ts): it is the authority for FAILED vs UNKNOWN rows
 * and must not depend on API modules. This module is the single API-side
 * source for wallet.service and discovery.
 */
export const DEFINITE_NO_BROADCAST_CODES = new Set([
  'INVALID_ADDRESS', 'INVALID_AMOUNT', 'AMOUNT_TOO_LARGE', 'UNSUPPORTED', 'UNSUPPORTED_ASSET',
  'INSUFFICIENT_FUNDS', 'INVALID_DESTINATION', 'CORRELATION_PAYLOAD_MISMATCH',
  'TX_HASH_ALREADY_RECORDED', 'FEE_TOO_HIGH', 'TX_NOT_AUTHORIZED',
  'APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'DAILY_LIMIT_EXCEEDED',
  'AUTHORIZATION_REQUIRED', 'AUTHORIZATION_USED', 'AUTHORIZATION_EXPIRED', 'AUTHORIZATION_PAYLOAD_MISMATCH',
]);

export function isDefiniteNoBroadcastError(err: unknown): boolean {
  const e: any = err;
  const code = String(e?.code ?? '');
  const msg = String(e?.message ?? err ?? '');
  if (DEFINITE_NO_BROADCAST_CODES.has(code)) return true;
  if (e?.status === 400 && code !== 'BROADCAST_FAILED') return true;
  return /requires SIGNER_ENABLED|WALLET_MASTER_SECRET not configured|SIGNER_URL is not configured|Invalid destination|exceeds signer per-send|Insufficient funds|did not return a real on-chain tx hash|escrow release requires/i.test(msg);
}
