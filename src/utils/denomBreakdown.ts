import { parseDecimalToBigInt, bigintToDecimalString } from './money.js';
export interface DenomBreakdown { parts: string[]; total: string; remainder: string }
export function decomposeAmount(amount: string, denominations: readonly string[]): DenomBreakdown {
  const ds = denominations.map(d=>({canon:d,big:parseDecimalToBigInt(d)})).filter(d=>d.big>0n).sort((x,y)=>x.big>y.big?-1:x.big<y.big?1:0);
  if(!ds.length) throw new Error('No pool denominations configured');
  let rem = parseDecimalToBigInt(amount);
  if(rem<=0n) throw new Error('amount must be positive');
  const total = rem; const parts: string[] = [];
  for(const d of ds){ const c = rem / d.big; rem -= c*d.big; if(parts.length + Number(c) > 10000) throw new Error('amount decomposes into too many parts'); for(let i=0n;i<c;i++) parts.push(d.canon); }
  return { parts, remainder: bigintToDecimalString(rem), total: bigintToDecimalString(total) };
}
export function isExactBreakdown(amount: string, denominations: readonly string[]): boolean { try { return decomposeAmount(amount, denominations).remainder==='0'; } catch { return false; } }
