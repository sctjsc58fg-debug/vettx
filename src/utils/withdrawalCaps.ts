import { AssetCode } from '@prisma/client';
import { env } from '../config/env.js';
import { parseDecimalToBigInt, bigintToDecimalString } from './money.js';

/**
 * Withdrawal caps are USD-DENOMINATED, not raw coin units. The old defaults
 * (1,000 per tx / 10,000 per day, compared directly against the coin amount)
 * allowed 1,000 BTC in a single withdrawal. Conversion uses a per-asset USD
 * price table (env ASSET_USD_PRICES_JSON, e.g. {"BTC":100000,"ETH":3000}) and
 * FAILS CLOSED: an asset with no configured price is not withdrawable when
 * caps are USD-based -- there is no safe default price to fall back to, and
 * guessing one re-opens the raw-units hole. Stablecoins (USDT/USDC/DAI...)
 * should be configured ~1.0 by the operator.
 *
 * The legacy raw-unit env vars remain as an additional, tighter bound only
 * when explicitly set to non-default per-asset values via
 * WITHDRAWAL_TX_LIMIT_<ASSET> / WITHDRAWAL_DAILY_LIMIT_<ASSET>; the global
 * raw-unit defaults are ignored (they were the bug).
 */
export function assetUsdPrice(asset: AssetCode): bigint | null {
  // returns USD price scaled by 1e18, or null when unconfigured
  try {
    const raw = (env as any).ASSET_USD_PRICES_JSON as string | undefined;
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, unknown>;
    const v = map[String(asset)];
    if (v == null) return null;
    const scaled = parseDecimalToBigInt(String(v));
    return scaled > 0n ? scaled : null;
  } catch { return null; }
}

export interface CapCheck { ok: boolean; reason?: string; usdValueScaled?: bigint }

export function checkWithdrawalCaps(args: { asset: AssetCode; amount: string; dailyUsdSoFarScaled: bigint }): CapCheck {
  const price = assetUsdPrice(args.asset);
  if (price == null) {
    return { ok: false, reason: 'No USD price configured for asset ' + args.asset + ' (ASSET_USD_PRICES_JSON); refusing withdrawal (caps are USD-denominated and fail closed without a price)' };
  }
  const amt = parseDecimalToBigInt(args.amount);
  // usdScaled = amount(1e18) * price(1e18) / 1e18  -> USD * 1e18
  const usdScaled = (amt * price) / 10n ** 18n;
  const txCapUsd = parseDecimalToBigInt(env.WITHDRAWAL_TX_LIMIT_USD || '10000');
  if (usdScaled > txCapUsd) {
    return { ok: false, reason: 'Withdrawal USD value ' + bigintToDecimalString(usdScaled) + ' exceeds per-transaction USD limit ' + (env.WITHDRAWAL_TX_LIMIT_USD || '10000'), usdValueScaled: usdScaled };
  }
  const dailyCapUsd = parseDecimalToBigInt(env.WITHDRAWAL_DAILY_LIMIT_USD || '50000');
  if (args.dailyUsdSoFarScaled + usdScaled > dailyCapUsd) {
    return { ok: false, reason: 'Withdrawal would exceed rolling 24h USD limit ' + (env.WITHDRAWAL_DAILY_LIMIT_USD || '50000') + ' (already withdrawn USD ' + bigintToDecimalString(args.dailyUsdSoFarScaled) + ' in window)', usdValueScaled: usdScaled };
  }
  // Optional tighter per-asset raw-unit ceilings (operator-set only).
  const rawTx = (env as any)['WITHDRAWAL_TX_LIMIT_' + args.asset] as string | undefined;
  if (rawTx && amt > parseDecimalToBigInt(rawTx)) {
    return { ok: false, reason: 'Withdrawal amount exceeds per-asset limit ' + rawTx + ' ' + args.asset, usdValueScaled: usdScaled };
  }
  return { ok: true, usdValueScaled: usdScaled };
}

/** USD value (1e18-scaled) of anamount of an asset, or null if unpriced. */
export function usdValueScaled(asset: AssetCode, amount: string): bigint | null {
  const price = assetUsdPrice(asset); if (price == null) return null;
  return (parseDecimalToBigInt(amount) * price) / 10n ** 18n;
}
export function usdValueFromWindow(asset: AssetCode, amountInAsset: string): bigint | null { return usdValueScaled(asset, amountInAsset); }
