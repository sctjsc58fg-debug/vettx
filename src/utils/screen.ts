import { createHash } from 'node:crypto';
import { Network } from '@prisma/client';
import { env } from '../config/env.js';
import { ValidationError } from './errors.js';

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
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Encode(bytes: Buffer): string {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = bytes.length ? BigInt('0x' + bytes.toString('hex')) : 0n;
  let out = '';
  while (n > 0n) { out = B58_ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  return B58_ALPHABET.charAt(0).repeat(zeros) + out;
}
function tronBase58Check(payload: Buffer): string {
  const c1 = createHash('sha256').update(payload).digest();
  const c2 = createHash('sha256').update(c1).digest();
  return base58Encode(Buffer.concat([payload, c2.subarray(0, 4)]));
}
function canonicalTronAddress(input: string): string {
  const a = input.trim();
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return a;
  const hex = a.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{42}$/.test(hex)) return tronBase58Check(Buffer.from(hex.toLowerCase(), 'hex'));
  if (/^[0-9a-fA-F]{40}$/.test(hex)) return tronBase58Check(Buffer.concat([Buffer.from([0x41]), Buffer.from(hex.toLowerCase(), 'hex')]));
  return a.toLowerCase();
}
/** Canonical comparison form for blocklist screening (see header). */
export function canonicalAddressForScreen(network: Network, address: string): string {
  const a = String(address ?? '').trim();
  if (EVM_NETWORKS.has(network)) return a.replace(/^0x/i, '').toLowerCase();
  if (network === Network.TRON) return canonicalTronAddress(a);
  return a.toLowerCase();
}
export function screenAddress(network: Network, address: string | undefined | null): void {
  if (!address) return;
  const blocked = env.ADDRESS_BLOCKLIST.split(',').map((s) => s.trim()).filter(Boolean).map((s) => canonicalAddressForScreen(network, s));
  if (blocked.includes(canonicalAddressForScreen(network, address))) {
    throw new ValidationError('Address is on the operator blocklist for ' + network);
  }
}
