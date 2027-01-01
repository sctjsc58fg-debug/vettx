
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
 * FAIL CLOSED on a missing snapshot: the old fallback fed the gross CRYPTO
 * amount into the USD tiers (e.g. 0.5 BTC read as $0.50 -> 200bps). A
 * null/empty/non-positive fiat value now throws; orders snapshot
 * listing.price at creation so this never fires in practice.
 */
export function platformFeeTierBps(fiatValue: string): number {
  const v = parseDecimalToBigInt(fiatValue);
  if (v <= 0n) throw new Error('platformFeeTierBps: fiat value must be positive (missing fiatPriceSnapshot); refusing to guess a USD tier from the crypto amount');
  if (v < 100n * SCALE) return 200;
  if (v < 1000n * SCALE) return 150;
  return 100;
}
export function tieredFeeAmount(grossCryptoAmount: string, fiatValue: string | null | undefined): string {
  if (fiatValue == null || String(fiatValue).trim() === '') {
    throw new Error('tieredFeeAmount: no fiat value (fiatPriceSnapshot missing on order); refusing to treat the crypto amount as USD');
  }
  return feeAmount(grossCryptoAmount, platformFeeTierBps(String(fiatValue)));
}

/**
 * Gas reserve. A native-asset send pays amount + chain fee from the SAME
 * balance, so spending a full balance can never broadcast (the signer
 * correctly throws INSUFFICIENT_FUNDS), and releasing gross-fee leaves
 * nothing for the fee leg or its own gas. Spend paths must require
 * balance >= amount + reserve. The reserve is booked in the ledger when
 * funds are credited/locked; releasing it returns it to available.
 * Env: GAS_RESERVE_<ASSET>, fallback GAS_RESERVE_DEFAULT, fallback 0.
 */
export function gasReserveFor(asset: string, envLike: Record<string, string | undefined>): bigint {
  const raw = envLike['GAS_RESERVE_' + asset] ?? envLike['GAS_RESERVE_DEFAULT'] ?? '0';
  try { const v = parseDecimalToBigInt(String(raw)); return v > 0n ? v : 0n; } catch { return 0n; }
}

/**
 * Pool network fee: the EXPLICIT, disclosed per-note fee that funds the
 * on-chain gas of the pool. Pool deposits, payouts and sweeps always move the
 * exact fixed denomination D (never D - reserve): the fee is charged ON TOP
 * at entry so the shared hot wallet holds D + fee per note and pays D + gas
 * per payout without ever eating into pooled principal. Sweeps from a user's
 * custodial address send D + fee to the pool (the user's address pays the
 * sweep's own chain fee on top); direct deposits ask for D + fee + tag.
 * Built-in defaults are realistic single-transfer fees, capped well below the
 * tag window (smallest denomination / 10). Operators can override per asset
 * with POOL_NETWORK_FEE_<ASSET> (or POOL_NETWORK_FEE_DEFAULT); a fee that
 * leaves no room in the deposit tag window fails closed at intent creation.
 */
export const DEFAULT_POOL_NETWORK_FEES: Record<string, string> = {
  BTC: '0.00001', // 1,000 sats (window for 0.001 BTC = 10,000 sats)
  ETH: '0.0001',
  BNB: '0.0001',
  SOL: '0.0005',
  TRX: '0.3',
  XRP: '0.001',
  XMR: '0.0001',
};
export function defaultPoolNetworkFee(asset: string): bigint {
  const raw = DEFAULT_POOL_NETWORK_FEES[String(asset)] ?? '0';
  try { const v = parseDecimalToBigInt(raw); return v > 0n ? v : 0n; } catch { return 0n; }
}
export function poolNetworkFeeFor(asset: string, envLike: Record<string, string | undefined>): bigint {
  const raw = envLike['POOL_NETWORK_FEE_' + asset] ?? envLike['POOL_NETWORK_FEE_DEFAULT'];
  if (raw === undefined || String(raw).trim() === '') return defaultPoolNetworkFee(asset);
  try { const v = parseDecimalToBigInt(String(raw)); return v > 0n ? v : 0n; } catch { return 0n; }
}
export function canAffordWithGas(balance: bigint, amount: bigint, reserve: bigint): boolean {
  return balance >= amount + reserve;
}
export function spendableAfterGas(balance: bigint, reserve: bigint): bigint {
  const v = balance - reserve; return v > 0n ? v : 0n;
}
/**
 * Fee-aware send split. A native-asset send of amount A from balance B pays
 * A + gas from B. Sending the full balance (or full locked gross) therefore
 * can never broadcast: the signer correctly throws INSUFFICIENT_FUNDS.
 * Sweep/payout/release paths must send amountNet = min(want, balance -
 * reserve) and treat the reserve as gas budget that is never left to
 * chance. reserveLeft is the unfunded remainder after the split.
 */
export function feeAwareSendSplit(balance: bigint, wantAmount: bigint, reserve: bigint): { sendAmount: bigint; reserveLeft: bigint; fullyFunded: boolean } {
  const spendable = spendableAfterGas(balance, reserve);
  const sendAmount = wantAmount < spendable ? wantAmount : spendable;
  return { sendAmount, reserveLeft: balance - sendAmount, fullyFunded: sendAmount >= wantAmount };
}
