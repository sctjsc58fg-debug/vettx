import { Network } from '@prisma/client';
import { ValidationError } from './errors.js';

/**
 * Canonical txHash handling (double-credit guard).
 *
 * The deposit idempotency key is `deposit:<network>:<txHash>`, so the txHash
 * MUST be one canonical string per chain regardless of how the caller
 * rendered it: hex hashes differing only in letter case are the same
 * transaction, and suffixes such as BTC `<txid>#1` must never reach an
 * explorer URL / RPC param. Every credit path therefore (a) validates the
 * format per chain here before any chain call, and (b) stores/keys on the
 * canonical hash returned by the chain response (see VerifiedTx.txHash),
 * never on the user-supplied string.
 *
 * Canonical forms:
 * - EVM (ETHEREUM/SEPOLIA/BSC): `0x` + 64 lowercase hex.
 * - BITCOIN / XRP / TRON / MONERO: 64 lowercase hex (`^[0-9a-f]{64}$`).
 * - SOLANA / SOLANA_DEVNET: base58 signature, case-SENSITIVE (preserved).
 */
const EVM_TX_HASH = /^0x[0-9a-f]{64}$/;
const HEX64_TX_HASH = /^[0-9a-f]{64}$/;
const SOLANA_TX_HASH = /^[1-9A-HJ-NP-Za-km-z]{87,88}$/;

function isEvmNetwork(network: Network): boolean {
  return network === Network.ETHEREUM || network === Network.SEPOLIA || network === Network.BSC;
}
function isSolanaNetwork(network: Network): boolean {
  return network === Network.SOLANA || network === Network.SOLANA_DEVNET;
}
function isHex64Network(network: Network): boolean {
  return network === Network.BITCOIN || network === Network.XRP || network === Network.TRON || network === Network.MONERO;
}

/** Validate `txHash` format for `network` and return its canonical form. Throws ValidationError on any malformed input. */
export function normalizeTxHash(network: Network, txHash: string): string {
  const raw = String(txHash ?? '').trim();
  if (isEvmNetwork(network)) {
    const lowered = raw.toLowerCase();
    if (!EVM_TX_HASH.test(lowered)) throw new ValidationError('Invalid txHash format for ' + network + ': expected 0x followed by 64 hex characters');
    return lowered;
  }
  if (isHex64Network(network)) {
    const lowered = raw.toLowerCase();
    if (!HEX64_TX_HASH.test(lowered)) throw new ValidationError('Invalid txHash format for ' + network + ': expected 64 hex characters');
    return lowered;
  }
  if (isSolanaNetwork(network)) {
    if (!SOLANA_TX_HASH.test(raw)) throw new ValidationError('Invalid txHash format for ' + network + ': expected an 87-88 character base58 signature');
    return raw;
  }
  throw new ValidationError('Unsupported network for txHash validation: ' + network);
}

export function isValidTxHashFormat(network: Network, txHash: string): boolean {
  try {
    normalizeTxHash(network, txHash);
    return true;
  } catch {
    return false;
  }
}

/**
 * Canonical hash taken from the chain response. The chain's own hash must
 * resolve to exactly the (already normalised) requested hash — a mismatch
 * means the RPC answered for a different transaction than the ledger would
 * key on, so refuse rather than credit under a caller-chosen key.
 */
export function solanaSiblingNetwork(network: Network): Network | null {
  if (network === Network.SOLANA) return Network.SOLANA_DEVNET;
  if (network === Network.SOLANA_DEVNET) return Network.SOLANA;
  return null;
}

/**
 * Defence-in-depth against the Solana mainnet/devnet double credit: the two
 * networks share addresses and signatures, and their ledger keys are
 * network-scoped (`deposit:SOLANA:<sig>` vs `deposit:SOLANA_DEVNET:<sig>`),
 * so the same signature could credit twice. Primary fix is genesis-pin +
 * split RPCs; this additionally refuses a credit whose signature is already
 * recorded (ledger credit keys, either prefix, or a CREDITED intent) on the
 * sibling network.
 */
/**
 * Idempotency keys under which a signature may already have credited on the
 * sibling network (`deposit:<net>:<sig>` + `pool-deposit:<net>:<sig>`).
 * Shared by the DB check and the schema-free guard keys in credits.ts.
 */
export function solanaSiblingCreditKeys(network: Network, txHash: string): string[] {
  const sibling = solanaSiblingNetwork(network);
  if (!sibling) return [];
  return ['deposit:' + sibling + ':' + txHash, 'pool-deposit:' + sibling + ':' + txHash];
}

export async function solanaCreditRecordedOnSiblingNetwork(client: any, network: Network, txHash: string, outputIndex?: number): Promise<boolean> {
  const sibling = solanaSiblingNetwork(network);
  if (!sibling) return false;
  // Per-output guard: only the SAME output on the sibling network blocks.
  // A batched tx paying two recipients ON MAINNET must still credit both;
  // the bare-txHash block below would strand every output after the first.
  const suffix = outputIndex ?? 0;
  const key = suffix === 0 ? 'deposit:' + sibling + ':' + txHash : 'deposit:' + sibling + ':' + txHash + ':' + suffix;
  const hit = await client.escrowLedgerEntry.findUnique({ where: { idempotencyKey: key }, select: { id: true } }).catch(() => null);
  if (hit) return true;
  if (suffix === 0) {
    const legacy = await client.escrowLedgerEntry.findUnique({ where: { idempotencyKey: 'pool-deposit:' + sibling + ':' + txHash }, select: { id: true } }).catch(() => null);
    if (legacy) return true;
    // Legacy bare-hash guard for pre-per-output rows: any suffixed sibling
    // credit also blocks output 0 (it credited this signature's outputs there).
    const suffixed = await client.escrowLedgerEntry.findFirst({ where: { idempotencyKey: { startsWith: 'deposit:' + sibling + ':' + txHash + ':' } }, select: { id: true } }).catch(() => null);
    if (suffixed) return true;
    const intent = await client.depositIntent.findFirst({ where: { network: sibling, txHash, status: 'CREDITED', outputIndex: { in: [null, 0] } }, select: { id: true } }).catch(() => null);
    return !!intent;
  }
  return false;
}

export function canonicalTxHashFromChain(network: Network, chainTxHash: string | undefined | null, requestedTxHash: string): string {
  if (chainTxHash == null || String(chainTxHash).trim() === '') return requestedTxHash;
  const canonical = normalizeTxHash(network, String(chainTxHash));
  if (canonical !== requestedTxHash) {
    throw new Error('Chain response txHash mismatch for ' + network + ': requested ' + requestedTxHash + ', chain returned ' + canonical);
  }
  return canonical;
}
