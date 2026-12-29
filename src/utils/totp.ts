import { createHmac, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Authenticator-app (TOTP, RFC 6238) helpers built only on Node crypto:
 * - Secret: 20 random bytes, base32-encoded for authenticator apps (otpauth://).
 * - Code: HMAC-SHA1, 30s step, 6 digits, +/-1 step window for clock drift.
 * - At rest: AES-256-GCM encrypted with TOTP_ENC_KEY (never stored plaintext).
 * - Replay defence: caller must persist the matched step (totpLastStep).
 */

const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecretBase32(): string {
  const bytes = randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32.charAt((value >>> bits) & 31);
    }
  }
  if (bits > 0) out += BASE32.charAt((value << (5 - bits)) & 31);
  return out;
}

function base32ToBuffer(secretBase32: string): Buffer {
  const clean = secretBase32.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character in TOTP secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function hotp(key: Buffer, counter: bigint): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const digest = createHmac('sha1', key).update(msg).digest();
  const offset = (digest[19] as number) & 0x0f; // RFC4226: low nibble only
  // >>> 0: JS bitwise ops are signed 32-bit; without it, codes can go negative.
  const binary = (((digest[offset] as number) & 0x7f) << 24 | ((digest[offset + 1] as number) & 0xff) << 16 | ((digest[offset + 2] as number) & 0xff) << 8 | (digest[offset + 3] as number)) >>> 0;
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** Current code for a secret (used by tests/diagnostics; never log). */
export function totpCodeAt(secretBase32: string, unixSeconds: number): string {
  const counter = BigInt(Math.floor(unixSeconds / STEP_SECONDS));
  return hotp(base32ToBuffer(secretBase32), counter);
}

export interface TotpMatch { matched: boolean; step: bigint | null; }

/** Verify a 6-digit code with +/-1 step drift window and replay guard. */
export function verifyTotpCode(secretBase32: string, code: string, lastStep: bigint | null, nowMs = Date.now()): TotpMatch {
  const cleaned = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(cleaned)) return { matched: false, step: null };
  let key: Buffer;
  try { key = base32ToBuffer(secretBase32); } catch { return { matched: false, step: null }; }
  const current = BigInt(Math.floor(nowMs / 1000 / STEP_SECONDS));
  const candidate = Buffer.from(cleaned);
  for (const delta of [0n, -1n, 1n]) {
    const step = current + delta;
    if (step < 0n) continue;
    if (lastStep !== null && step <= lastStep) continue; // replay / older code
    const expected = Buffer.from(hotp(key, step));
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return { matched: true, step };
    }
  }
  return { matched: false, step: null };
}

export function buildOtpAuthUrl(secretBase32: string, accountEmail: string, issuer = 'P2P Marketplace'): string {
  const label = encodeURIComponent(issuer + ':' + accountEmail);
  const params = new URLSearchParams({ secret: secretBase32, issuer, digits: String(DIGITS), period: String(STEP_SECONDS) });
  return 'otpauth://totp/' + label + '?' + params.toString();
}

/* ---------- AES-256-GCM encryption of the secret at rest ---------- */

function encKey(): Buffer {
  const raw = env.TOTP_ENC_KEY;
  if (!raw) throw new Error('TOTP_ENC_KEY is not configured');
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('TOTP_ENC_KEY must decode to 32 bytes (64 hex chars)');
  return buf;
}

/** Format: v1.<ivHex>.<tagHex>.<cipherHex> */
export function encryptTotpSecret(secretBase32: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encKey(), iv);
  const cipherText = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('hex'), tag.toString('hex'), cipherText.toString('hex')].join('.');
}

export function decryptTotpSecret(stored: string): string {
  const parts = stored.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported TOTP secret format');
  const decipher = createDecipheriv('aes-256-gcm', encKey(), Buffer.from(parts[1] as string, 'hex'));
  decipher.setAuthTag(Buffer.from(parts[2] as string, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(parts[3] as string, 'hex')), decipher.final()]).toString('utf8');
}

/* ---------- One-time recovery codes (shown once, stored hashed) ---------- */

export function generateRecoveryCodes(count = 10): { raw: string[]; normalizedHashInput: string[] } {
  const raw: string[] = [];
  for (let i = 0; i < count; i++) {
    const hex = randomBytes(5).toString('hex'); // 10 hex chars -> 5+5 groups
    raw.push(hex.slice(0, 5) + '-' + hex.slice(5));
  }
  return { raw, normalizedHashInput: raw.map(normalizeRecoveryCode) };
}

export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

export function recoveryCodeHashInput(code: string): string {
  return 'totp-recovery:' + normalizeRecoveryCode(code);
}
