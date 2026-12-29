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
  return ({ SEPOLIA: env.SEPOLIA_RPC_URL, ETHEREUM: env.ETH_RPC_URL, BSC: env.BSC_RPC_URL, TRON: env.TRON_RPC_URL, BITCOIN: env.BTC_RPC_URL, SOLANA: env.SOLANA_RPC_URL, SOLANA_DEVNET: env.SOLANA_RPC_URL, XRP: env.XRP_RPC_URL, MONERO: env.XMR_RPC_URL } as Record<Network,string|undefined>)[n];
}
// (Token contract configuration was removed: token assets are unsupported by design.)
