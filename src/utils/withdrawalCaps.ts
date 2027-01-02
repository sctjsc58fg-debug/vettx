import { AssetCode, Prisma } from '@prisma/client';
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
// Parse ASSET_USD_PRICES_JSON once per raw value (instead of JSON.parse on
// every cap check); invalid/missing entries stay unpriced (fail closed).
let assetUsdRawCache: string | undefined;
let assetUsdTable = new Map<string, bigint | null>();
function loadAssetUsdTable(raw: string | undefined): Map<string, bigint | null> {
  if (raw === assetUsdRawCache) return assetUsdTable;
  assetUsdRawCache = raw;
  assetUsdTable = new Map();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (v == null) continue;
          try {
            const scaled = parseDecimalToBigInt(String(v));
            assetUsdTable.set(k, scaled > 0n ? scaled : null);
          } catch { assetUsdTable.set(k, null); }
        }
      }
    } catch { /* invalid JSON -> empty table, fail closed */ }
  }
  return assetUsdTable;
}
export function assetUsdPrice(asset: AssetCode): bigint | null {
  // returns USD price scaled by 1e18, or null when unconfigured
  const raw = (env as any).ASSET_USD_PRICES_JSON as string | undefined;
  return loadAssetUsdTable(raw).get(String(asset)) ?? null;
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

/**
 * Restore the rolling withdrawal tallies (raw coin units AND USD) after a
 * claimed withdrawal/payout is proven never broadcast. The single inverse of
 * the tally booking in escrow.requestWithdrawal / pool.withdraw: clamps at 0,
 * and restores USD only when the asset has a configured price (booking fails
 * closed without one, so there is nothing to restore for unpriced assets).
 */
export async function restoreVelocity(
  tx: { walletAccount: { update(args: { where: { id: string }; data: { dailyWithdrawn: Prisma.Decimal; dailyWithdrawnUsd?: Prisma.Decimal } }): Promise<unknown> } },
  acct: { id: string; dailyWithdrawn: { toString(): string }; dailyWithdrawnUsd: { toString(): string } },
  asset: AssetCode,
  amount: string,
): Promise<void> {
  const restoredRaw = parseDecimalToBigInt(acct.dailyWithdrawn.toString()) - parseDecimalToBigInt(amount);
  const data: { dailyWithdrawn: Prisma.Decimal; dailyWithdrawnUsd?: Prisma.Decimal } = {
    dailyWithdrawn: new Prisma.Decimal(restoredRaw > 0n ? bigintToDecimalString(restoredRaw) : '0'),
  };
  const usd = usdValueScaled(asset, amount);
  if (usd != null) {
    const restoredUsd = parseDecimalToBigInt(acct.dailyWithdrawnUsd.toString()) - usd;
    data.dailyWithdrawnUsd = new Prisma.Decimal(restoredUsd > 0n ? bigintToDecimalString(restoredUsd) : '0');
  }
  await tx.walletAccount.update({ where: { id: acct.id }, data });
}
