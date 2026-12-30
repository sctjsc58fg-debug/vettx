import { Network, AssetCode } from '@prisma/client';
import { env } from './env.js';
import { isValidAddressForNetwork } from '../utils/address.js';
import { isNativeAsset } from './networks.js';
import { ValidationError } from '../utils/errors.js';

/**
 * Platform profit (Part: fee). The escrow fee is tiered 1%-2% by order fiat
 * value (see platformFeeTierBps in utils/money.ts; ESCROW_FEE_BPS is retained
 * only for back-compat validation). It is deducted once at release and
 * broadcast on-chain to the hardcoded platform fee wallet for the escrow network.
 *
 * Profit wallets are configured ONCE via PLATFORM_FEE_ADDRESSES_JSON
 * (e.g. {"SEPOLIA":"0x...","BITCOIN":"tb1..."}), typically set in .env/compose.
 * If no valid wallet is configured for a network, releases on that network fail
 * closed BEFORE any ledger claim (see escrow.service requirePlatformFeeWallet).
 */
export function platformFeeWallets(): Partial<Record<Network, string>> {
  if (!env.PLATFORM_FEE_ADDRESSES_JSON) return {};
  try {
    const parsed = JSON.parse(env.PLATFORM_FEE_ADDRESSES_JSON) as Record<string, unknown>;
    const out: Partial<Record<Network, string>> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v) out[k as Network] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function platformFeeWalletFor(network: Network, asset: AssetCode): string | null {
  if (!isNativeAsset(network, asset)) return null;
  const addr = platformFeeWallets()[network];
  if (!addr) return null;
  return isValidAddressForNetwork(network, addr) ? addr : null;
}

/** Fail-closed: throws a clear ValidationError when no valid fee wallet is configured. */
export function requirePlatformFeeWallet(network: Network, asset: AssetCode): string {
  const addr = platformFeeWalletFor(network, asset);
  if (!addr) {
    throw new ValidationError(
      `Platform fee wallet is not configured for ${network}/${asset}. Set PLATFORM_FEE_ADDRESSES_JSON with a valid native ${network} address (e.g. {"${network}":"<your platform wallet>"}).`
    );
  }
  return addr;
}
