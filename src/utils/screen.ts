import { Network } from '@prisma/client';
import { env } from '../config/env.js';
import { ValidationError } from './errors.js';
import { normalizeTronAddress } from './encoding.js';

/**
 * Optional address blocklist. Addresses are compared in CANONICAL form per
 * network (ADDRESS_BLOCKLIST is comma-separated; empty list screens nothing):
 *  - EVM: optional 0x prefix stripped, lowercased (checksum-case variants and
 *    0x-less entries match).
 *  - TRON: normalized to base58check (hex 41…, bare 20-byte hex, and T…
 *    forms all match each other).
 *  - others: trimmed + lowercased exact match.
 * Called before pool note mint / pool payout broadcast, at payout-address
 * registration, and before every escrow release broadcast. Not an
 * AML/sanctions integration — just an operator denylist for known-bad
 * addresses.
 */
const EVM_NETWORKS = new Set<Network>([Network.SEPOLIA, Network.ETHEREUM, Network.BSC]);
function canonicalTronAddress(input: string): string {
  const a = input.trim();
  const normalized = normalizeTronAddress(a);
  if (normalized !== a) return normalized;
  return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a) ? a : a.toLowerCase();
}
/** Canonical comparison form for blocklist screening (see header). */
export function canonicalAddressForScreen(network: Network, address: string): string {
  const a = String(address ?? '').trim();
  if (EVM_NETWORKS.has(network)) return a.replace(/^0x/i, '').toLowerCase();
  if (network === Network.TRON) return canonicalTronAddress(a);
  return a.toLowerCase();
}
// Parse/canonicalise ADDRESS_BLOCKLIST lazily once per network and only when
// the raw env value changes (env is process-wide in practice).
let blocklistRawCache: string | undefined;
const blocklistCache = new Map<Network, Set<string>>();
function blockedAddresses(network: Network): Set<string> {
  const raw = env.ADDRESS_BLOCKLIST ?? '';
  if (raw !== blocklistRawCache) {
    blocklistRawCache = raw;
    blocklistCache.clear();
  }
  let set = blocklistCache.get(network);
  if (!set) {
    set = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => canonicalAddressForScreen(network, s)));
    blocklistCache.set(network, set);
  }
  return set;
}
export function screenAddress(network: Network, address: string | undefined | null): void {
  if (!address) return;
  const blocked = blockedAddresses(network);
  if (blocked.size && blocked.has(canonicalAddressForScreen(network, address))) {
    throw new ValidationError('Address is on the operator blocklist for ' + network);
  }
}
