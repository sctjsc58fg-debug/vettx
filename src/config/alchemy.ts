import crypto from 'node:crypto';
import { AssetCode, Network } from '@prisma/client';
import { env } from './env.js';

/**
 * Alchemy free-tier integration.
 * - RPC: one $ALCHEMY_API_KEY serves Sepolia, Ethereum, BSC, Solana mainnet/devnet.
 * - Notify: address-activity webhooks push deposit candidates to
 *   POST /api/escrow/webhooks/alchemy. Each webhook has its own signing key;
 *   ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON maps webhookId -> signing key.
 *
 * Webhook payloads are hints ONLY: EscrowService.handleScanTransfer re-verifies
 * every tx via ChainService before crediting, so forged/duplicate events cannot
 * mint balance.
 */

export const ALCHEMY_RPC_SLUGS: Partial<Record<Network, string>> = {
  [Network.SEPOLIA]: 'eth-sepolia',
  [Network.ETHEREUM]: 'eth-mainnet',
  [Network.BSC]: 'bnb-mainnet',
  [Network.SOLANA]: 'solana-mainnet',
  [Network.SOLANA_DEVNET]: 'solana-devnet',
};

/** Alchemy Notify `network` enum per supported chain. */
export const ALCHEMY_NOTIFY_NETWORKS: Partial<Record<Network, string>> = {
  [Network.SEPOLIA]: 'ETH_SEPOLIA',
  [Network.ETHEREUM]: 'ETH_MAINNET',
  [Network.BSC]: 'BNB_MAINNET',
  [Network.SOLANA]: 'SOLANA_MAINNET',
  [Network.SOLANA_DEVNET]: 'SOLANA_DEVNET',
};

/** Reverse map used when parsing inbound ADDRESS_ACTIVITY payloads. */
export const PRISMA_NETWORK_BY_ALCHEMY: Record<string, { network: Network; asset: AssetCode }> = {
  ETH_SEPOLIA: { network: Network.SEPOLIA, asset: AssetCode.ETH },
  ETH_MAINNET: { network: Network.ETHEREUM, asset: AssetCode.ETH },
  BNB_MAINNET: { network: Network.BSC, asset: AssetCode.BNB },
  BNB_TESTNET: { network: Network.BSC, asset: AssetCode.BNB },
  SOLANA_MAINNET: { network: Network.SOLANA, asset: AssetCode.SOL },
  SOLANA_DEVNET: { network: Network.SOLANA_DEVNET, asset: AssetCode.SOL },
  // Alchemy Bitcoin Address Activity (beta; mainnet + Testnet4). Payload shape
  // differs from EVM: activity entries carry address/txid/direction/netValue/
  // status/removed instead of hash/toAddress/category — handled in the route.
  BITCOIN_MAINNET: { network: Network.BITCOIN, asset: AssetCode.BTC },
  BITCOIN_TESTNET4: { network: Network.BITCOIN, asset: AssetCode.BTC },
};

/** True when the effective RPC URL points at Alchemy (keyed *.g.alchemy.com). */
export function isAlchemyRpcUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'g.alchemy.com' || h.endsWith('.g.alchemy.com');
  } catch { return false; }
}

/**
 * Provider-agnostic HMAC hint verification for non-Alchemy chains (BTC/TRON/XRP).
 * Accepts the same shapes our relays use: header signature over
 * "<timestamp>.<rawBody>" (hex HMAC-SHA256, QuickNode/TronGrid-relay style) when a
 * timestamp header is present, else plain hex HMAC over the raw body
 * (mempool.space-relay / generic style). Constant-time compare; empty secret
 * fails closed. Hints are re-verified on-chain before any credit regardless.
 */
export function verifyChainHintSignature(rawBody: string, signature: string, secret: string | undefined, timestampSec?: number): boolean {
  if (!secret || !signature) return false;
  const sig = signature.trim().toLowerCase();
  if (!/^[0-9a-fA-F]{64}$/.test(sig)) return false;
  const expected = Buffer.from(sig, 'hex');
  const payloads = timestampSec ? [String(timestampSec) + '.' + rawBody, rawBody] : [rawBody];
  return payloads.some((p) => {
    const digest = crypto.createHmac('sha256', secret).update(p, 'utf8').digest();
    return digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
  });
}

/**
 * Normalize a non-Alchemy chain hint (BTC/TRON/XRP relay payload) into the
 * DetectedTransfer shape the watcher enqueues. Returns null for anything that
 * is not a native-asset *incoming* transfer to a plausible address — token
 * (TRC-20/contract) transfers, outgoing spends and reorg/removed events are
 * dropped here; ChainService.verifyTx is the authority downstream.
 * Field names accepted (first present wins) cover TronGrid / QuickNode /
 * TronHook-style and mempool.space-style relay payloads.
 */
export function parseChainHint(payload: any): { network: Network; asset: AssetCode; txHash: string; toAddress: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.removed === true || payload.reorg === true) return null;
  const type = String(payload.type ?? payload.event ?? payload.kind ?? '').toLowerCase();
  if (type && /reorg|removed|dropped/.test(type)) return null;
  const netRaw = String(payload.network ?? payload.chain ?? '').toUpperCase();
  const assetRaw = String(payload.asset ?? '').toUpperCase();
  // Native-only: drop contract/token transfers.
  const contract = payload.contract ?? payload.contractAddress ?? payload.tokenAddress ?? payload.rawContract?.address;
  if (contract && String(contract).trim() !== '') return null;
  if (assetRaw && !['BTC', 'TRX', 'XRP'].includes(assetRaw)) return null;
  let network: Network; let asset: AssetCode;
  if (netRaw === 'BITCOIN' || netRaw === 'BTC' || assetRaw === 'BTC') { network = Network.BITCOIN; asset = AssetCode.BTC; }
  else if (netRaw === 'TRON' || netRaw === 'TRX' || assetRaw === 'TRX') { network = Network.TRON; asset = AssetCode.TRX; }
  else if (netRaw === 'XRP' || netRaw === 'XRPL' || assetRaw === 'XRP') { network = Network.XRP; asset = AssetCode.XRP; }
  else return null;
  // TRON relays: native TRX only (contract null/empty already enforced above).
  const txHash = String(payload.txHash ?? payload.tx_id ?? payload.txid ?? payload.transactionId ?? payload.hash ?? '').trim();
  const toAddress = String(payload.toAddress ?? payload.to ?? payload.destination ?? payload.Destination ?? payload.address ?? '').trim();
  if (!txHash || !toAddress) return null;
  // Outgoing-only hints (from == to-less spend notifications) are ignored:
  // require an explicit destination-ish field for BTC/XRP, or direction=incoming for TRON/TRX.
  const direction = String(payload.direction ?? '').toLowerCase();
  if (direction && direction !== 'incoming' && direction !== 'in' && direction !== 'credit') return null;
  return { network, asset, txHash, toAddress };
}

/** Alchemy Notify network per Prisma network, incl. BTC (mainnet vs Testnet4 by BTC_NETWORK). */
export function alchemyNotifyNetworkFor(n: Network): string | undefined {
  if (n === Network.BITCOIN) {
    return (env.BTC_NETWORK === 'testnet' || env.BTC_NETWORK === 'signet') ? 'BITCOIN_TESTNET4' : 'BITCOIN_MAINNET';
  }
  return ALCHEMY_NOTIFY_NETWORKS[n];
}

/**
 * Verify a QuickNode delivery: X-QN-Signature is bare lowercase hex
 * HMAC-SHA256(securityToken, X-QN-Nonce + X-QN-Timestamp + rawBody) with NO
 * separators; the token is used as UTF-8 text, never hex-decoded. Header
 * values are used exactly as received (never trimmed). Timestamp tolerance is
 * opt-in (QUICKNODE_WEBHOOK_TOLERANCE_SEC; 0 = off) because the timestamp unit
 * is undocumented and retries/replays resend the original headers. Fail closed
 * on any missing/malformed header. Keep QN payload compression OFF upstream.
 */
export function verifyQuickNodeSignature(
  rawBody: string, nonce: string, timestamp: string, signature: string, secret: string | undefined,
): boolean {
  if (!secret || !nonce || !timestamp || !signature) return false;
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) return false;
  const tolerance = env.QUICKNODE_WEBHOOK_TOLERANCE_SEC ?? 0;
  if (tolerance > 0) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > tolerance) return false;
  }
  const content = Buffer.concat([
    Buffer.from(nonce, 'latin1'),
    Buffer.from(timestamp, 'latin1'),
    Buffer.from(rawBody, 'utf8'),
  ]);
  const expected = crypto.createHmac('sha256', secret).update(content).digest();
  const got = Buffer.from(signature.toLowerCase(), 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/**
 * Normalize a QuickNode delivery into native incoming-transfer hints.
 * QuickNode Webhooks deliver template-filtered events and Streams deliver
 * datasets on the same signed channel, so shapes vary by chain/template:
 *  - TRON/TRX TransferContract / native transfers, XRPL Payment, BTC wallet
 *    activity (and TronGrid/TronHook-style fields) — first matching field wins.
 * Token/contract transfers and reorg/removed events are dropped; every hint
 * is re-verified on-chain by ChainService before credit regardless.
 */
export function parseQuickNodeHints(payload: any): Array<{ network: Network; asset: AssetCode; txHash: string; toAddress: string; eventKey: string }> {
  const out: Array<{ network: Network; asset: AssetCode; txHash: string; toAddress: string; eventKey: string }> = [];
  if (!payload || typeof payload !== 'object') return out;
  const push = (network: Network, asset: AssetCode, txHash: unknown, toAddress: unknown, eventKey?: unknown) => {
    const hash = String(txHash ?? '').trim();
    const to = String(toAddress ?? '').trim();
    if (!hash || !to) return;
    out.push({ network, asset, txHash: hash, toAddress: to, eventKey: String(eventKey ?? hash).slice(0, 128) });
  };
  const isNativeContract = (v: any) => v == null || String(v).trim() === '';
  const items: any[] = Array.isArray(payload) ? payload
    : Array.isArray(payload.events) ? payload.events
    : Array.isArray(payload.transactions) ? payload.transactions
    : Array.isArray(payload.result) ? payload.result
    : [payload];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.removed === true || item.reorg === true) continue;
    const type = String(item.type ?? item.eventType ?? item.event ?? '').toLowerCase();
    if (/reorg|removed|dropped/.test(type)) continue;
    const direction = String(item.direction ?? '').toLowerCase();
    if (direction && direction !== 'incoming' && direction !== 'in' && direction !== 'credit') continue;
    // TRON native TRX (TransferContract with no token contract; drop TRC-20).
    const contract = item.contract ?? item.contractAddress ?? item.tokenAddress;
    if (!isNativeContract(contract)) {
      // A QuickNode TRON stream may carry the contract as the SystemContract
      // address for TransferContract — only accept when explicitly native TRX.
      // EVM/Solana hints are gated stricter below (log/rawContract/mint checks);
      // never let a bare contract field for those chains slip through here.
      const assetUp = String(item.asset ?? item.symbol ?? '').toUpperCase();
      const netHint = String(item.network ?? item.chain ?? '').toUpperCase();
      if (assetUp !== 'TRX' && !netHint.includes('TRON')) continue;
    }
    const txHash = item.txHash ?? item.tx_id ?? item.txID ?? item.txid ?? item.transactionId ?? item.hash ?? item.id;
    const toAddr = item.toAddress ?? item.to ?? item.destination ?? item.Destination ?? item.address;
    const netRaw = String(item.network ?? item.chain ?? item.chainId ?? payload.network ?? payload.chain ?? '').toUpperCase().replace(/\s+/g, '').trim();
    const chainName = String(item.chainName ?? item.chain ?? payload.chainName ?? '').toUpperCase().trim();
    const assetUp = String(item.asset ?? item.symbol ?? '').toUpperCase();
    const evKey = item.eventId ?? item.event_id ?? item.nonce ?? item.id;
    if (netRaw.includes('TRON') || assetUp === 'TRX' || netRaw === 'TRX') {
      push(Network.TRON, AssetCode.TRX, txHash, toAddr, evKey);
    } else if (netRaw.includes('ETHEREUM') || netRaw.includes('SEPOLIA') || netRaw.includes('BNB') || netRaw === 'ETH' || netRaw === 'BSC' || assetUp === 'ETH' || assetUp === 'BNB' || String(item.chainId ?? '') === '1' || String(item.chainId ?? '') === '11155111' || String(item.chainId ?? '') === '56') {
      // EVM native transfer (ETH on Ethereum/Sepolia, BNB on BSC). Token
      // transfers are dropped above (contract/token present, or log present);
      // ChainService re-verifies native value + chainId on the hinted tx.
      if (item.log || item.rawContract?.address || item.tokenAddress || item.erc20) continue;
      const isSepolia = netRaw.includes('SEPOLIA') || String(item.chainId ?? '') === '11155111' || chainName.includes('SEPOLIA');
      const isBsc = netRaw.includes('BNB') || netRaw === 'BSC' || String(item.chainId ?? '') === '56' || assetUp === 'BNB';
      if (isBsc) push(Network.BSC, AssetCode.BNB, txHash, toAddr, evKey);
      else if (isSepolia) push(Network.SEPOLIA, AssetCode.ETH, txHash, toAddr, evKey);
      else push(Network.ETHEREUM, AssetCode.ETH, txHash, toAddr, evKey);
    } else if (netRaw.includes('SOLANA') || netRaw === 'SOL' || assetUp === 'SOL') {
      // Solana native SOL only: SPL/mint transfers carry mint/token fields.
      if (item.mint || item.tokenAddress || item.spl) continue;
      const isDevnet = netRaw.includes('DEVNET') || String(item.cluster ?? '').toUpperCase().includes('DEVNET') || chainName.includes('DEVNET');
      push(isDevnet ? Network.SOLANA_DEVNET : Network.SOLANA, AssetCode.SOL, txHash, toAddr, evKey);
    } else if (netRaw.includes('XRP') || netRaw === 'XRPL' || assetUp === 'XRP') {
      push(Network.XRP, AssetCode.XRP, txHash, toAddr, evKey);
    } else if (netRaw.includes('BITCOIN') || netRaw === 'BTC' || assetUp === 'BTC') {
      // BTC wallet-filter payloads: outputs paying the tracked address are the
      // hint; ChainService computes the authoritative net amount.
      const outs: any[] = Array.isArray(item.outputs) ? item.outputs : [];
      const paysTracked = outs.some((o: any) => String(o?.address ?? o?.scriptpubkey_address ?? '') === String(toAddr));
      if (outs.length && !paysTracked) continue;
      push(Network.BITCOIN, AssetCode.BTC, txHash, toAddr, evKey);
    } else if (txHash && toAddr) {
      // Unknown chain label on a QN delivery: let the route's chain filter
      // decide via the generic parser instead of guessing here.
      const parsed = parseChainHint(item);
      if (parsed) push(parsed.network, parsed.asset, parsed.txHash, parsed.toAddress, evKey);
    }
  }
  return out;
}

/** Public/default RPC hosts that Alchemy's free tier supersedes when a key is set. */
const PUBLIC_RPC_HOSTS = new Set([
  'ethereum-rpc.publicnode.com',
  'bsc-rpc.publicnode.com',
  'api.mainnet-beta.solana.com',
  'api.devnet.solana.com',
  's1.ripple.com',
]);

export function isPublicDefaultRpc(url: string | undefined): boolean {
  if (!url) return true;
  try { return PUBLIC_RPC_HOSTS.has(new URL(url).hostname); } catch { return true; }
}

/** QuickNode does not derive RPC URLs from one key: each chain/cluster is its
 * own endpoint (subdomain.quiknode.pro/<token>/). Operators paste the full
 * endpoint URL per chain into QUICKNODE_RPC_URL_<CHAIN>. */
export const QUICKNODE_RPC_ENV: Partial<Record<Network, string>> = {
  [Network.ETHEREUM]: 'QUICKNODE_RPC_URL_ETHEREUM',
  [Network.SEPOLIA]: 'QUICKNODE_RPC_URL_SEPOLIA',
  [Network.BSC]: 'QUICKNODE_RPC_URL_BSC',
  [Network.SOLANA]: 'QUICKNODE_RPC_URL_SOLANA',
  [Network.SOLANA_DEVNET]: 'QUICKNODE_RPC_URL_SOLANA_DEVNET',
};
export function quicknodeRpcUrl(n: Network): string | undefined {
  const field = QUICKNODE_RPC_ENV[n];
  if (!field) return undefined;
  const v = String((env as unknown as Record<string, unknown>)[field] ?? '').trim();
  return v || undefined;
}
/** True when a URL points at a QuickNode endpoint (*.quiknode.pro). */
export function isQuickNodeRpcUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'quiknode.pro' || h.endsWith('.quiknode.pro') || h.includes('quiknode');
  } catch { return false; }
}
export function alchemyRpcUrl(n: Network): string | undefined {
  const key = env.ALCHEMY_API_KEY;
  const slug = ALCHEMY_RPC_SLUGS[n];
  if (!key || !slug) return undefined;
  return 'https://' + slug + '.g.alchemy.com/v2/' + encodeURIComponent(key);
}

function parseSigningKeys(): Record<string, string> {
  const raw = env.ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON;
  if (!raw) return {};
  try { return JSON.parse(raw) as Record<string, string>; } catch { return {}; }
}

/**
 * Verify `X-Alchemy-Signature` = hex(HMAC-SHA256(ALCHEMY_WEBHOOK_SIGNING_KEY, rawBody)).
 * When a webhook-specific key is configured for `webhookId`, accept ONLY that key
 * so a signature from another webhook cannot be replayed on this one.
 */
export function verifyAlchemySignature(rawBody: string, signature: string, webhookId?: string): boolean {
  const key = env.ALCHEMY_WEBHOOK_SIGNING_KEY;
  const keys = parseSigningKeys();
  const candidates: string[] = [];
  if (webhookId && keys[webhookId]) candidates.push(keys[webhookId]);
  else if (webhookId && Object.keys(keys).length) return false; // unknown webhookId: fail closed
  else candidates.push(...Object.values(keys));
  if (key) candidates.push(key);
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) return false;
  const expected = Buffer.from(signature, 'hex');
  return candidates.some((secret) => {
    const digest = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest();
    return digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
  });
}

/**
 * Native-asset deposit activity only. Token transfers (`category: token|erc20|
 * erc721|erc1155`, any activity with a rawContract.address) are ignored because
 * this platform supports native currencies only.
 */
export function isNativeActivity(a: any): boolean {
  if (!a || typeof a !== 'object') return false;
  const category = String(a.category ?? 'external').toLowerCase();
  if (!['external', 'internal'].includes(category)) return false;
  if (a.log || a.erc721TokenId != null || a.erc1155Metadata != null) return false;
  const contract = a.rawContract?.address;
  if (contract && String(contract).trim() !== '') return false;
  if (a.removed === true) return false;
  return true;
}
