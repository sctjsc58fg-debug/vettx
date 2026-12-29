import { randomBytes, createHash, timingSafeEqual } from 'crypto';

/** Random token shown to the user; only its SHA-256 hash is ever stored. */
export function generateSecureToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Constant-time comparison for hex hashes. */
export function tokensMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/** Parse a compact duration ("15m" | "1h" | "7d" | "30s") into milliseconds. */
export function parseDurationMs(value: string, fallbackMs: number): number {
  const match = /^([0-9]+)([smhd])$/.exec(value.trim());
  if (!match) return fallbackMs;
  const multipliers: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const unit = match[2];
  if (unit === undefined) return fallbackMs;
  const factor = multipliers[unit];
  if (factor === undefined) return fallbackMs;
  return Number(match[1]) * factor;
}