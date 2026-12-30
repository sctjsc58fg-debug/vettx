import { Network, AssetCode } from '@prisma/client';
import { env } from './env.js';
import { canonicalAmount, isListedDenomination, poolAccount } from '../utils/poolMath.mjs';
// Fixed pool denominations. Stables reuse the $10/$100/$1000 tier set.
// Deposits and payouts must match one of these exactly (see pool.service.ts).
export const POOL_DENOMINATIONS: Record<Network, Partial<Record<AssetCode, readonly string[]>>> = {
  BITCOIN: { [AssetCode.BTC]: ['0.001', '0.01', '0.1'] },
  ETHEREUM: { [AssetCode.ETH]: ['0.01', '0.1', '1'] },
  SEPOLIA: { [AssetCode.ETH]: ['0.01', '0.1', '1'] },
  TRON: { [AssetCode.TRX]: ['10', '100', '1000'] },
  SOLANA: { [AssetCode.SOL]: ['0.1', '1', '10'] },
  SOLANA_DEVNET: { [AssetCode.SOL]: ['0.1', '1', '10'] },
  BSC: { [AssetCode.BNB]: ['0.01', '0.1', '1'] },
  XRP: { [AssetCode.XRP]: ['10', '100', '1000'] },
  MONERO: { [AssetCode.XMR]: ['0.1', '1', '10'] },
};
export function poolDenominations(network: Network, asset: AssetCode): readonly string[] {
  return POOL_DENOMINATIONS[network]?.[asset] ?? [];
}
export function isPoolDenomination(network: Network, asset: AssetCode, amount: string): boolean {
  return isListedDenomination(amount, poolDenominations(network, asset));
}
export function poolAccountName(network: Network, asset: AssetCode, amount: string): string {
  return poolAccount(network, asset, canonicalAmount(amount));
}
// NATIVE CURRENCIES ONLY. Token assets (ERC-20/TRC-20/SPL stablecoins etc.) are
// intentionally unsupported everywhere: deposit detection, sends and the pool all
// operate on the chain's native asset only. Non-native pairs fail closed with
// clear UNSUPPORTED/validation errors.
export const NETWORK_ASSETS: Record<Network, AssetCode[]> = {
  BITCOIN: [AssetCode.BTC],
  ETHEREUM: [AssetCode.ETH],
  SEPOLIA: [AssetCode.ETH],
  TRON: [AssetCode.TRX],
  SOLANA: [AssetCode.SOL],
  SOLANA_DEVNET: [AssetCode.SOL],
  BSC: [AssetCode.BNB],
  XRP: [AssetCode.XRP],
  MONERO: [AssetCode.XMR],
};
export function isNativeAsset(network: Network, asset: AssetCode): boolean {
  return NETWORK_ASSETS[network]?.includes(asset) ?? false;
}
export function requiredConfirmations(n: Network): number {
  return { BITCOIN: env.BTC_CONFIRMATIONS, ETHEREUM: env.ETH_CONFIRMATIONS, SEPOLIA: 3, TRON: env.TRON_CONFIRMATIONS, SOLANA: env.SOL_CONFIRMATIONS, SOLANA_DEVNET: 3, BSC: env.BSC_CONFIRMATIONS, XRP: 4, MONERO: 10 }[n] ?? 3;
}
export function explorerTxUrl(n: Network, txHash: string): string {
  const base: Record<Network,string> = { BITCOIN:'https://mempool.space/tx/', ETHEREUM:'https://etherscan.io/tx/', SEPOLIA:'https://sepolia.etherscan.io/tx/', TRON:'https://tronscan.org/#/transaction/', SOLANA:'https://explorer.solana.com/tx/', SOLANA_DEVNET:'https://explorer.solana.com/tx/', BSC:'https://bscscan.com/tx/', XRP:'https://xrpscan.com/tx/', MONERO:'https://xmrchain.net/tx/' };
  return (base[n]??'') + txHash + (n===Network.SOLANA_DEVNET ? '?cluster=devnet' : n===Network.SOLANA ? '?cluster=mainnet-beta' : '');
}
export function rpcUrlFor(n: Network): string|undefined {
  // SOLANA and SOLANA_DEVNET have SEPARATE RPC URLs: sharing one URL let a
  // single-cluster RPC verify the same signature for both networks.
  // Never fall back to the other network's URL (or CHAIN_RPC_URL): if a
  // Solana RPC is unset, that network simply cannot verify/broadcast.
  return ({ SEPOLIA: env.SEPOLIA_RPC_URL, ETHEREUM: env.ETH_RPC_URL, BSC: env.BSC_RPC_URL, TRON: env.TRON_RPC_URL, BITCOIN: env.BTC_RPC_URL, SOLANA: env.SOLANA_RPC_URL, SOLANA_DEVNET: env.SOLANA_DEVNET_RPC_URL, XRP: env.XRP_RPC_URL, MONERO: env.XMR_RPC_URL } as Record<Network,string|undefined>)[n];
}

/**
 * True when a configured Solana RPC would serve BOTH networks from one
 * URL (same URL after trailing-slash normalisation). env validation refuses
 * this at startup; this predicate is the runtime back-stop and unit-test
 * surface for the double-credit configuration.
 */
export function solanaRpcUrlsCollide(): boolean {
  const a = (env.SOLANA_RPC_URL || '').trim().replace(/\/+$/, '');
  const b = (env.SOLANA_DEVNET_RPC_URL || '').trim().replace(/\/+$/, '');
  return !!a && a === b;
}
/**
 * Solana cluster identity = genesis hash (getGenesisHash). SOLANA and
 * SOLANA_DEVNET derive identical addresses and share the signature space,
 * so the ONLY binding between a tx and its claimed network is which cluster
 * the verifying RPC belongs to. Verification (and signer broadcasts) must
 * pin the RPC's genesis hash to the claimed network and refuse on mismatch:
 * a devnet tx then cannot mint SOLANA (mainnet) balance, and vice versa.
 * Values confirmed against the public RPCs (api.mainnet-beta / api.devnet).
 */
export const SOLANA_GENESIS_HASHES: Partial<Record<Network, string>> = {
  [Network.SOLANA]: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  [Network.SOLANA_DEVNET]: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};

// (Token contract configuration was removed: token assets are unsupported by design.)
