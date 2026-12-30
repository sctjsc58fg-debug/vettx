
// BigInt decimal math only — never float money. Scale 10^18 matches Decimal(36,18).
export const SCALE = 10n ** 18n;
export function parseDecimalToBigInt(v: string): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v.trim()); if (!m) throw new Error('Invalid decimal: '+v);
  const neg = m[1]==='-'; const whole = BigInt(m[2] as string); const frac = ((m[3]??'')+'000000000000000000').slice(0,18);
  const out = whole*SCALE + BigInt(frac||'0'); return neg?-out:out;
}
export function bigintToDecimalString(v: bigint): string {
  const neg=v<0n; const a=neg?-v:v; const w=a/SCALE; const f=(a%SCALE).toString().padStart(18,'0').replace(/0+$/,'');
  return (neg?'-':'')+w.toString()+(f?'.'+f:'');
}
export function meetsExpected(received: string, expected: string): boolean { return parseDecimalToBigInt(received) >= parseDecimalToBigInt(expected); }
export function isBelow(received: string, expected: string): boolean { return parseDecimalToBigInt(received) < parseDecimalToBigInt(expected); }
export function feeAmount(amount: string, bps: number): string { if(bps<=0) return '0'; const a=parseDecimalToBigInt(amount); return bigintToDecimalString((a*BigInt(bps))/10000n); }
/**
 * Platform fee on a successful order: tiered 1%-2% by order fiat value.
 *   fiat value < $100        -> 2.00% (200 bps)
 *   $100 <= fiat value < $1000 -> 1.50% (150 bps)
 *   fiat value >= $1000      -> 1.00% (100 bps)
 * When no fiat value is available (no price snapshot) the gross crypto
 * amount itself is the tier basis (documented fallback).
 */
export function platformFeeTierBps(fiatValue: string): number {
  const v = parseDecimalToBigInt(fiatValue);
  if (v < 100n * SCALE) return 200;
  if (v < 1000n * SCALE) return 150;
  return 100;
}
export function tieredFeeAmount(grossCryptoAmount: string, fiatValue: string | null | undefined): string {
  return feeAmount(grossCryptoAmount, platformFeeTierBps(fiatValue ?? grossCryptoAmount));
}
