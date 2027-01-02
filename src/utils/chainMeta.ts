import { Network, AssetCode } from '@prisma/client';

/**
 * Pure chain metadata shared by the API and the signer process (no env/Prisma
 * client import): native assets, Solana genesis hashes and the dual-provider
 * RPC rotation inputs. Callers pass their own env-like object.
 */

// NATIVE CURRENCIES ONLY. Token assets are intentionally unsupported everywhere.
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

export const SOLANA_GENESIS_HASHES: Partial<Record<Network, string>> = {
  [Network.SOLANA]: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  [Network.SOLANA_DEVNET]: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};

export type RpcProviderName = 'alchemy' | 'quicknode' | 'explicit' | 'public';
export interface RpcProvider { provider: RpcProviderName; url: string; }
export type RpcEnv = Record<string, unknown>;

export const ALCHEMY_RPC_SLUGS: Partial<Record<Network, string>> = {
  [Network.SEPOLIA]: 'eth-sepolia',
  [Network.ETHEREUM]: 'eth-mainnet',
  [Network.BSC]: 'bnb-mainnet',
  [Network.SOLANA]: 'solana-mainnet',
  [Network.SOLANA_DEVNET]: 'solana-devnet',
};

/** QuickNode endpoints are per chain/cluster: QUICKNODE_RPC_URL_<CHAIN>. */
export const QUICKNODE_RPC_ENV: Partial<Record<Network, string>> = {
  [Network.ETHEREUM]: 'QUICKNODE_RPC_URL_ETHEREUM',
  [Network.SEPOLIA]: 'QUICKNODE_RPC_URL_SEPOLIA',
  [Network.BSC]: 'QUICKNODE_RPC_URL_BSC',
  [Network.SOLANA]: 'QUICKNODE_RPC_URL_SOLANA',
  [Network.SOLANA_DEVNET]: 'QUICKNODE_RPC_URL_SOLANA_DEVNET',
};

const RPC_URL_ENV: Partial<Record<Network, string>> = {
  SEPOLIA: 'SEPOLIA_RPC_URL',
  ETHEREUM: 'ETH_RPC_URL',
  BSC: 'BSC_RPC_URL',
  TRON: 'TRON_RPC_URL',
  BITCOIN: 'BTC_RPC_URL',
  SOLANA: 'SOLANA_RPC_URL',
  SOLANA_DEVNET: 'SOLANA_DEVNET_RPC_URL',
  XRP: 'XRP_RPC_URL',
  MONERO: 'XMR_RPC_URL',
};

/** Public/default RPC hosts that Alchemy's free tier supersedes when a key is set. */
const PUBLIC_RPC_HOSTS = new Set([
  'ethereum-rpc.publicnode.com',
  'bsc-rpc.publicnode.com',
  'api.mainnet-beta.solana.com',
  'api.devnet.solana.com',
  's1.ripple.com',
]);

function envString(envLike: RpcEnv, key: string | undefined): string | undefined {
  if (!key) return undefined;
  const v = envLike[key];
  return typeof v === 'string' ? v : v == null ? undefined : String(v);
}

export function alchemyRpcUrlFor(n: Network, envLike: RpcEnv): string | undefined {
  const key = (envString(envLike, 'ALCHEMY_API_KEY') ?? '').trim();
  const slug = ALCHEMY_RPC_SLUGS[n];
  if (!key || !slug) return undefined;
  return 'https://' + slug + '.g.alchemy.com/v2/' + encodeURIComponent(key);
}

export function quicknodeRpcUrlFor(n: Network, envLike: RpcEnv): string | undefined {
  const field = QUICKNODE_RPC_ENV[n];
  if (!field) return undefined;
  const v = (envString(envLike, field) ?? '').trim();
  return v || undefined;
}

export function isPublicDefaultRpcUrl(url: string | undefined): boolean {
  if (!url) return true;
  try { return PUBLIC_RPC_HOSTS.has(new URL(url).hostname.toLowerCase()); } catch { return true; }
}

export function explicitRpcUrlFor(n: Network, envLike: RpcEnv): string | undefined {
  const field = RPC_URL_ENV[n];
  if (!field) return undefined;
  const v = envString(envLike, field);
  // SOLANA_DEVNET always has its own devnet default (never the mainnet URL).
  if (n === Network.SOLANA_DEVNET) return v || 'https://api.devnet.solana.com';
  return v;
}

export function classifyRpcProviderUrl(url: string | undefined): RpcProviderName {
  if (!url) return 'public';
  const lower = url.toLowerCase();
  if (lower.includes('.g.alchemy.com') || lower.includes('alchemy.com')) return 'alchemy';
  if (lower.includes('quiknode') || lower.includes('quicknode')) return 'quicknode';
  return 'explicit';
}

/**
 * All configured RPC providers for a network, deduped by URL.
 * SOLANA and SOLANA_DEVNET have SEPARATE RPC URLs: never fall back to the
 * other network's URL. A public-default explicit URL is kept only as a
 * last-resort provider when no key-backed provider exists.
 */
export function rpcProvidersForNetwork(n: Network, envLike: RpcEnv): RpcProvider[] {
  const explicit = explicitRpcUrlFor(n, envLike);
  const out: RpcProvider[] = [];
  const add = (provider: RpcProviderName, url: string | undefined) => {
    const u = (url ?? '').trim();
    if (!u || out.some((p) => p.url === u)) return;
    out.push({ provider, url: u });
  };
  const alchemy = alchemyRpcUrlFor(n, envLike);
  const quicknode = quicknodeRpcUrlFor(n, envLike);
  const explicitIsDefault = isPublicDefaultRpcUrl(explicit);
  add('alchemy', alchemy);
  add('quicknode', quicknode);
  if (explicit && !explicitIsDefault) add(classifyRpcProviderUrl(explicit), explicit);
  const modeRaw = envString(envLike, 'RPC_PROVIDER_MODE');
  const mode = (modeRaw ?? 'auto').trim().toLowerCase() || 'auto';
  let filtered = out;
  if (mode === 'alchemy') filtered = out.filter((p) => p.provider === 'alchemy');
  else if (mode === 'quicknode') filtered = out.filter((p) => p.provider === 'quicknode');
  else if (mode === 'explicit') filtered = out.filter((p) => p.provider === 'explicit');
  if (filtered.length) out.splice(0, out.length, ...filtered);
  if (!out.length && explicit && explicitIsDefault) add('public', explicit);
  return out;
}
