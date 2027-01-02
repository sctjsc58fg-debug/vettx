import { createHash } from 'node:crypto';

/** Pure encoding helpers (no Prisma/env): shared by API services and the signer. */

/** Standard Bitcoin / TRON base58 alphabet. */
export const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Ripple (XRP) base58 alphabet. */
export const XRP_BASE58_ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';

export function base58Encode(bytes: Buffer, alphabet: string = BASE58_ALPHABET): string {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = bytes.length ? BigInt('0x' + bytes.toString('hex')) : 0n;
  let out = '';
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  return alphabet.charAt(0).repeat(zeros) + out;
}

/** base58check (double-SHA256 checksum, first 4 bytes) with the given alphabet. */
export function base58CheckEncode(payload: Buffer, alphabet: string = BASE58_ALPHABET): string {
  const c1 = createHash('sha256').update(payload).digest();
  const c2 = createHash('sha256').update(c1).digest();
  return base58Encode(Buffer.concat([payload, c2.subarray(0, 4)]), alphabet);
}

/** Tron canonical base58check (T...) from a 21-byte 0x41||hash payload. */
export function tronBase58Check(payload: Buffer): string { return base58CheckEncode(payload); }

/**
 * Normalize a Tron address in any form the node returns (41-prefixed hex,
 * bare 20-byte hex, or already base58 T...) to canonical base58check.
 * This makes hex<->base58 comparisons exact before any credit decision.
 */
export function normalizeTronAddress(addr: string): string {
  const a = String(addr ?? '').trim();
  if (!a) return '';
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return a;
  const hex = a.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{42}$/.test(hex)) return tronBase58Check(Buffer.from(hex.toLowerCase(), 'hex'));
  if (/^[0-9a-fA-F]{40}$/.test(hex)) return tronBase58Check(Buffer.concat([Buffer.from([0x41]), Buffer.from(hex.toLowerCase(), 'hex')]));
  return a;
}
