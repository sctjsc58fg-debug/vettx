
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
