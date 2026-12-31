import { Network, AssetCode } from '@prisma/client';
import { env } from './env.js';
import { alchemyRpcUrl, isPublicDefaultRpc, quicknodeRpcUrl } from './alchemy.js';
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
export type RpcProviderName = 'alchemy' | 'quicknode' | 'explicit' | 'public';
export interface RpcProvider { provider: RpcProviderName; url: string; }
// Round-robin rotation state (per process). rpcUrlFor() advances the counter
// on every call so consecutive verifications / watcher ticks / broadcasts
// alternate between Alchemy and QuickNode (and any explicit pin), spreading
// quota across providers instead of hammering one into its rate limit. A
// provider that answers 429 (or fails) is cooled down (noteRpcRateLimited /
// noteRpcFailureForUrl) and skipped until the cooldown expires; the other
// provider(s) keep serving. Clear with noteRpcSuccessForUrl.
const rpcRotationCounter = new Map<Network, number>();
const rpcCooldownUntil = new Map<string, number>();
function rpcCooldownKey(n: Network, url: string): string { return n + ':' + url; }
function rpcCooldownSec(kind: 'rate-limit' | 'failure'): number {
  try {
    const v = kind === 'rate-limit' ? env.RPC_RATE_LIMIT_COOLDOWN_SEC : env.RPC_FAILURE_COOLDOWN_SEC;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  } catch { /* env not parsed yet during early imports */ }
  return kind === 'rate-limit' ? 60 : 15;
}
export function noteRpcRateLimited(n: Network, url: string | undefined): void {
  if (!url) return;
  rpcCooldownUntil.set(rpcCooldownKey(n, url), Date.now() + rpcCooldownSec('rate-limit') * 1000);
}
export function noteRpcFailureForUrl(n: Network, url: string | undefined): void {
  if (!url) return;
  const key = rpcCooldownKey(n, url);
  const prev = Math.max(0, (rpcCooldownUntil.get(key) ?? 0) - Date.now());
  const base = rpcCooldownSec('failure') * 1000;
  rpcCooldownUntil.set(key, Date.now() + Math.min(5 * 60_000, Math.max(base, prev * 2 || base)));
}
export function noteRpcSuccessForUrl(n: Network, url: string | undefined): void {
  if (!url) return;
  rpcCooldownUntil.delete(rpcCooldownKey(n, url));
}
export function isRpcRateLimitError(e: unknown): boolean {
  const m = String((e as any)?.message ?? e ?? '').toLowerCase();
  return /\b429\b|rate.?limit|too many requests|over capacity|quota|exceeded|-32005|request rate/i.test(m);
}
function classifyRpcProvider(url: string | undefined): RpcProviderName {
  if (!url) return 'public';
  const lower = url.toLowerCase();
  if (lower.includes('.g.alchemy.com') || lower.includes('alchemy.com')) return 'alchemy';
  if (lower.includes('quiknode') || lower.includes('quicknode')) return 'quicknode';
  return 'explicit';
}
/**
 * All configured RPC providers for a network, deduped by URL.
 * SOLANA and SOLANA_DEVNET have SEPARATE RPC URLs: sharing one URL let a
 * single-cluster RPC verify the same signature for both networks. Never fall
 * back to the other network's URL (or CHAIN_RPC_URL): each Solana network
 * only ever sees its own explicit/Alchemy/QuickNode endpoints, and genesis
 * pinning in ChainService/signer is the per-call back-stop.
 * A public-default explicit URL (publicnode / api.*.solana.com / s1.ripple)
 * is kept only as a last-resort provider when no key-backed provider exists.
 */
export function rpcProvidersFor(n: Network): RpcProvider[] {
  const explicit = ({ SEPOLIA: env.SEPOLIA_RPC_URL, ETHEREUM: env.ETH_RPC_URL, BSC: env.BSC_RPC_URL, TRON: env.TRON_RPC_URL, BITCOIN: env.BTC_RPC_URL, SOLANA: env.SOLANA_RPC_URL, SOLANA_DEVNET: env.SOLANA_DEVNET_RPC_URL, XRP: env.XRP_RPC_URL, MONERO: env.XMR_RPC_URL } as Record<Network,string|undefined>)[n];
  const out: RpcProvider[] = [];
  const add = (provider: RpcProviderName, url: string | undefined) => {
    const u = (url ?? '').trim();
    if (!u || out.some((p) => p.url === u)) return;
    out.push({ provider, url: u });
  };
  const alchemy = alchemyRpcUrl(n);
  const quicknode = quicknodeRpcUrl(n);
  const explicitIsDefault = isPublicDefaultRpc(explicit);
  // Key-backed providers first (Alchemy, then QuickNode); an operator-pinned
  // non-default explicit URL joins the rotation unless RPC_PROVIDER_MODE
  // pins a single provider. Public defaults are the final fallback.
  add('alchemy', alchemy);
  add('quicknode', quicknode);
  if (explicit && !explicitIsDefault) add(classifyRpcProvider(explicit), explicit);
  const mode = (env as { RPC_PROVIDER_MODE?: string }).RPC_PROVIDER_MODE ?? 'auto';
  let filtered = out;
  if (mode === 'alchemy') filtered = out.filter((p) => p.provider === 'alchemy');
  else if (mode === 'quicknode') filtered = out.filter((p) => p.provider === 'quicknode');
  else if (mode === 'explicit') filtered = out.filter((p) => p.provider === 'explicit');
  if (filtered.length) out.splice(0, out.length, ...filtered);
  // Public defaults (publicnode / api.*.solana.com) are a LAST RESORT only:
  // never rotate key-backed providers onto an unkeyed public endpoint.
  if (!out.length && explicit && explicitIsDefault) add('public', explicit);
  return out;
}
/** Healthy providers in rotation order starting at the next round-robin slot.
 * Cooled-down providers are skipped unless every provider is cooled (then
 * the full list is returned so work can still proceed rather than stall). */
export function rpcProvidersRotating(n: Network): RpcProvider[] {
  const all = rpcProvidersFor(n);
  if (!all.length) return all;
  const start = (rpcRotationCounter.get(n) ?? 0) % all.length;
  const rotated = [...all.slice(start), ...all.slice(0, start)];
  const healthy = rotated.filter((p) => (rpcCooldownUntil.get(rpcCooldownKey(n, p.url)) ?? 0) <= Date.now());
  return healthy.length ? healthy : rotated;
}
/** True when ANY provider for the network is (or was) cooled down — used by
 * the watcher/signer to decide whether a fresh rotation step is needed. */
export function anyRpcCooledDown(n: Network): boolean {
  return rpcProvidersFor(n).some((p) => (rpcCooldownUntil.get(rpcCooldownKey(n, p.url)) ?? 0) > Date.now());
}
/** Advance the round-robin start slot for a network (one step per call/tick). */
export function advanceRpcRotation(n: Network): void {
  rpcRotationCounter.set(n, (rpcRotationCounter.get(n) ?? 0) + 1);
}
export function rpcUrlFor(n: Network): string|undefined {
  const providers = rpcProvidersRotating(n);
  if (!providers.length) return undefined;
  advanceRpcRotation(n);
  return providers[0]!.url;
}

/**
 * True when a configured Solana RPC would serve BOTH networks from one
 * URL (same URL after trailing-slash normalisation). env validation refuses
 * this at startup; this predicate is the runtime back-stop and unit-test
 * surface for the double-credit configuration.
 */
export function solanaRpcUrlsCollide(): boolean {
  const norm = (u: string | undefined) => (u || '').trim().replace(/\/+$/, '');
  // Explicit per-network URLs must differ (original double-credit guard)...
  const a = norm(env.SOLANA_RPC_URL); const b = norm(env.SOLANA_DEVNET_RPC_URL);
  if (!!a && a === b) return true;
  // ...and so must every configured provider URL across the two networks
  // (Alchemy slugs differ by construction; QuickNode endpoints are per
  // cluster, so an operator pasting one URL into both must fail closed too).
  const main = new Set<string>(); const dev = new Set<string>();
  for (const p of rpcProvidersFor(Network.SOLANA)) main.add(norm(p.url));
  for (const p of rpcProvidersFor(Network.SOLANA_DEVNET)) dev.add(norm(p.url));
  return [...main].some((u) => u && dev.has(u));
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
/**
 * How long a deposit intent may sit in CONFIRMING before reconciliation
 * may mark it FAILED. The old default reused RECONCILE_STUCK_MINUTES=5,
 * far shorter than a BTC confirmation wait; the per-network value below
 * always wins when longer, and the reconciler re-drives verifyTx before
 * failing (see escrow.service reconcileStuck).
 */
export const CONFIRMING_TIMEOUT_MINUTES: Partial<Record<Network, number>> = {
  BITCOIN: 1440, ETHEREUM: 360, SEPOLIA: 360, BSC: 360,
  TRON: 360, SOLANA: 180, SOLANA_DEVNET: 180, XRP: 120, MONERO: 1440,
};
export function confirmingTimeoutMinutes(n: Network): number {
  const per = CONFIRMING_TIMEOUT_MINUTES[n] ?? 0;
  const global = (env as unknown as { DEPOSIT_CONFIRMING_TIMEOUT_MINUTES?: number }).DEPOSIT_CONFIRMING_TIMEOUT_MINUTES ?? 1440;
  return Math.max(per, global, env.RECONCILE_STUCK_MINUTES);
}

export const SOLANA_GENESIS_HASHES: Partial<Record<Network, string>> = {
  [Network.SOLANA]: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  [Network.SOLANA_DEVNET]: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};

// (Token contract configuration was removed: token assets are unsupported by design.)
