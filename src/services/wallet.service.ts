import { Network, AssetCode } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { NETWORK_ASSETS } from '../config/networks.js';
import { ValidationError } from '../utils/errors.js';
import { deriveRealAddress } from '../utils/address.js';
import { sendFromUserWallet, hotAddressForUser } from '../utils/signer.js';
import { chainService, type VerifiedTx } from './chain.service.js';


/**
 * Real wallet address derivation and server-side RPC verification boundary.
 * Custodial escrow model (no smart contracts): seller deposits to a platform-derived
 * address; funds at that address ARE the lock. Release broadcasts from the same
 * derived keys via signer.ts (local env keys for now; KMS optional later).
 * EVM supports native ETH/BNB only for sends.
 */
export interface WalletProvider {
  deriveAddress(userId: string, network: Network, asset: AssetCode, index: number): Promise<string>;
  verifyDepositOnChain(network: Network, txHash: string, asset?: AssetCode): Promise<VerifiedTx>;
  lockToEscrow(args: { orderId: string; network: Network; asset: AssetCode; amount: string; fromAddress: string; depositTxHash?: string }): Promise<{ escrowTxHash: string }>;
  releaseEscrow(args: { orderId: string; sellerId?: string; network: Network; asset: AssetCode; amount: string; toAddress: string }): Promise<{ releaseTxHash: string }>;
  send(args: { fromUserId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; fromIndex?: number; correlationId: string }): Promise<{ txHash: string }>;
  depositAddress(userId: string, network: Network, asset: AssetCode): string;
  /** Exact-hash proof a broadcast landed (signer-recorded hash for this correlationId, verified on-chain). Never amount-matched. */
  discoverOutgoingTx(args: { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date; correlationId?: string; expectedTxHash?: string }): Promise<string | null>;
}
/**
 * Monero subaddress layout (single monero-wallet-rpc account_index 0):
 *   - index 0 is RESERVED for the custodial pool hot deposit address only
 *   - user deposit subaddresses start at XMR_USER_SUBADDRESS_MIN (1+)
 * Sharing index 0 with users allowed the pool upsert to reassign the first
 * user's DepositAddress row to POOL_OWNER_ID and steal subsequent deposits.
 */
export const XMR_POOL_SUBADDRESS_INDEX = 0;
export const XMR_USER_SUBADDRESS_MIN = 1;

async function xmrWalletRpc(method: string, params: Record<string, unknown>): Promise<any> {
  const url = env.XMR_WALLET_RPC_URL;
  if (!url) throw new Error('MONERO real addresses require XMR_WALLET_RPC_URL (monero-wallet-rpc)');
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error('XMR wallet RPC HTTP ' + r.status);
  const j: any = await r.json();
  if (j?.error) throw new Error('XMR wallet RPC ' + method + ': ' + JSON.stringify(j.error));
  return j?.result;
}

/** Resolve (or create) a subaddress at a specific address_index under account 0. */
async function xmrWalletRpcAddress(index: number): Promise<string> {
  if (!Number.isInteger(index) || index < 0) throw new Error('XMR address_index must be a non-negative integer');
  try {
    const got = await xmrWalletRpc('get_address', { account_index: 0, address_index: index });
    if (got?.address) return String(got.address);
  } catch {
    // Fall through to create_address path.
  }
  // create_address only appends the next index; walk until we reach `index`.
  for (let guard = 0; guard < index + 8; guard++) {
    const created = await xmrWalletRpc('create_address', {
      account_index: 0,
      label: index === XMR_POOL_SUBADDRESS_INDEX ? 'pool' : 'user-sub',
    });
    const createdIndex = Number(created?.address_index);
    if (createdIndex === index && created?.address) return String(created.address);
    if (createdIndex > index) {
      const got = await xmrWalletRpc('get_address', { account_index: 0, address_index: index });
      if (got?.address) return String(got.address);
      break;
    }
  }
  throw new Error('XMR wallet RPC could not resolve subaddress index ' + index);
}
export class RealWalletProvider implements WalletProvider {
  assertEscrowAvailable(): void {
    if (!env.WALLET_MASTER_SECRET && !(env.SIGNER_ENABLED && env.SIGNER_URL)) {
      throw new ValidationError('Escrow unavailable: configure WALLET_MASTER_SECRET or SIGNER_ENABLED+SIGNER_URL');
    }
  }
  async deriveAddress(userId: string, network: Network, asset: AssetCode, index: number): Promise<string> {
    if (network === Network.MONERO) return xmrWalletRpcAddress(index);
    if (env.SIGNER_ENABLED && env.SIGNER_URL) {
      const { deriveAddressRemote } = await import('../utils/signerClient.js');
      const r = await deriveAddressRemote({ userId, network, asset, index });
      return r.address;
    }
    const secret = env.WALLET_MASTER_SECRET;
    if (!secret) throw new Error('WALLET_MASTER_SECRET not configured');
    const hrp = env.BTC_NETWORK === 'mainnet' ? 'bc' : env.BTC_NETWORK === 'regtest' ? 'bcrt' : 'tb';
    return deriveRealAddress(secret, userId, network, asset, index, hrp, env.WALLET_MNEMONIC);
  }
  async verifyDepositOnChain(network: Network, txHash: string, asset?: AssetCode): Promise<VerifiedTx> { return chainService.verifyTx(network, txHash, asset); }
  /**
   * Custodial lock: funds already sit at the seller deposit address after a verified
   * on-chain deposit. No smart-contract call — record a deterministic custodial lock id.
   */
  async lockToEscrow(args: { orderId: string; network: Network; asset: AssetCode; amount: string; fromAddress: string; depositTxHash?: string }): Promise<{ escrowTxHash: string }> {
    if (!args.orderId) throw new ValidationError('orderId required for custodial lock');
    // Prefer the verified deposit tx hash as the lock proof; otherwise a deterministic custodial id.
    if (args.depositTxHash) return { escrowTxHash: args.depositTxHash };
    return { escrowTxHash: 'custodial_lock_' + args.orderId };
  }
  /**
   * Custodial release: broadcast from the seller's derived deposit keys to the buyer payout address.
   * Requires SIGNER_ENABLED=true and a live RPC (e.g. Sepolia for testing). No synthetic tx hashes.
   */
  async releaseEscrow(args: { orderId: string; sellerId?: string; network: Network; asset: AssetCode; amount: string; toAddress: string }): Promise<{ releaseTxHash: string }> {
    if (!args.toAddress) throw new ValidationError('Buyer payout address required for escrow release');
    if (!args.sellerId) throw new ValidationError('sellerId required for custodial release (funds leave the seller deposit address)');
    if (!env.SIGNER_ENABLED) {
      throw new ValidationError('Escrow release requires SIGNER_ENABLED=true (real broadcast via local keys; use Sepolia for testnets)');
    }
    const txHash = await sendFromUserWallet({
      fromUserId: args.sellerId,
      network: args.network,
      asset: args.asset,
      amount: args.amount,
      toAddress: args.toAddress,
      fromIndex: 0,
      correlationId: 'order_release_' + args.orderId,
    });
    if (!txHash || txHash.startsWith('mock_')) {
      throw new ValidationError('Release broadcast did not return a real on-chain tx hash');
    }
    return { releaseTxHash: txHash };
  }
  async send(args: { fromUserId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; fromIndex?: number; correlationId: string }): Promise<{ txHash: string }> {
    if (!env.SIGNER_ENABLED) {
      throw new ValidationError('On-chain send requires SIGNER_ENABLED=true (real broadcast; use Sepolia for testnets)');
    }
    const txHash = await sendFromUserWallet(args);
    if (!txHash || txHash.startsWith('mock_')) {
      throw new ValidationError('Send did not return a real on-chain tx hash');
    }
    return { txHash };
  }
  depositAddress(userId: string, network: Network, asset: AssetCode) { return hotAddressForUser(userId, network, asset, 0); }
  /** Delegates to discovery.ts (all chains, exact-hash only). null = not found/cannot prove, never "proven absent". */
  async discoverOutgoingTx(a: { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date; correlationId?: string; expectedTxHash?: string }): Promise<string | null> {
    const { discoverOutgoingTx } = await import('./discovery.js');
    return discoverOutgoingTx(a);
  }
}
export function activeProvider(): WalletProvider { return new RealWalletProvider(); }
export class WalletService {
  constructor(private provider: WalletProvider = activeProvider()) {}
  get providerRef() { return this.provider; }
  assertEscrowAvailable(): void {
    const provider = this.provider as WalletProvider & { assertEscrowAvailable?: () => void };
    if (typeof provider.assertEscrowAvailable === 'function') {
      provider.assertEscrowAvailable();
      return;
    }
    // Fallback: custodial escrow needs a master secret for address derivation.
    if (!env.WALLET_MASTER_SECRET && !(env.SIGNER_ENABLED && env.SIGNER_URL)) {
      throw new ValidationError('Escrow unavailable: configure WALLET_MASTER_SECRET or SIGNER_ENABLED+SIGNER_URL');
    }
  }
  assertAssetOnNetwork(network: Network, asset: AssetCode) {
    if (!NETWORK_ASSETS[network]?.includes(asset)) throw new ValidationError('UNSUPPORTED: asset ' + asset + ' is not supported on network ' + network + ' (native currencies only: ' + (NETWORK_ASSETS[network] ?? []).join(', ') + ')');
  }
  async getOrCreateDepositAddress(userId: string, network: Network, asset: AssetCode) {
    this.assertAssetOnNetwork(network, asset);
    const existing = await prisma.depositAddress.findFirst({ where: { userId, network, asset, isActive: true }, orderBy: { derivationIndex: 'asc' } });
    if (existing) return existing;
    if (network === Network.MONERO) {
      // XMR subaddresses come from ONE wallet account, so deriveAddress(userId) alone
      // would give every user the same address. Allocate a globally unique subaddress
      // index per user (stored in derivationIndex) so the destination address itself
      // attributes every deposit to exactly one account. Unique(network,address)
      // constraint + retry resolves concurrent allocation races.
      // NEVER allocate XMR_POOL_SUBADDRESS_INDEX (0): that index is reserved for the
      // pool hot deposit address. User indices start at XMR_USER_SUBADDRESS_MIN (1).
      for (let attempt = 0; attempt < 8; attempt++) {
        const again = await prisma.depositAddress.findFirst({ where: { userId, network, asset, isActive: true } });
        if (again) return again;
        const max = await prisma.depositAddress.aggregate({ where: { network }, _max: { derivationIndex: true } });
        let idx = (max._max.derivationIndex ?? -1) + 1;
        if (idx < XMR_USER_SUBADDRESS_MIN) idx = XMR_USER_SUBADDRESS_MIN;
        if (idx === XMR_POOL_SUBADDRESS_INDEX) idx = XMR_USER_SUBADDRESS_MIN;
        const address = await this.provider.deriveAddress(userId, network, asset, idx);
        try { return await prisma.depositAddress.create({ data: { userId, network, asset, address, derivationIndex: idx } }); }
        catch { const winner = await prisma.depositAddress.findFirst({ where: { network, address } }); if (winner && winner.userId === userId) return winner; /* collision with another user's idx: retry with next */ }
      }
      throw new Error('XMR subaddress allocation failed after retries');
    }
    const address = await this.provider.deriveAddress(userId, network, asset, 0);
    try { return await prisma.depositAddress.create({ data: { userId, network, asset, address, derivationIndex: 0 } }); }
    catch { const winner = await prisma.depositAddress.findFirst({ where: { network, address } }); if (winner && winner.userId === userId) return winner; throw new Error('deposit address collision with another account; refusing to hand out a foreign address'); }
  }
  async freshDepositAddress(userId: string, network: Network, asset: AssetCode) {
    // Shared-address model: one deposit address per user/network/asset; intents differentiate orders/top-ups.
    return this.getOrCreateDepositAddress(userId, network, asset);
  }
  /**
   * Privacy-mode fresh address: a NEW derivation index per call for this
   * user/network/asset, bucketed by amount tier so the same tier reuses
   * its own address while different amounts NEVER share one (address reuse
   * is what lets an observer link a deposit address -> pool -> exit).
   * Index layout: base tiers start at 1000 + tier*10000; within a tier a
   * per-user sequence (count of that user's rows at/above the base) picks
   * the next free slot. Monero is exempt upstream (already private); the
   * guard here keeps XMR on its existing globally-unique subaddress path.
   */
  async freshAddressForAmount(userId: string, network: Network, asset: AssetCode, derivationIndex: number) {
    this.assertAssetOnNetwork(network, asset);
    if (network === Network.MONERO || asset === AssetCode.XMR) return this.getOrCreateDepositAddress(userId, network, asset);
    for (let attempt = 0; attempt < 20; attempt++) {
      const idx = derivationIndex + attempt;
      const address = await this.provider.deriveAddress(userId, network, asset, idx);
      const clash = await prisma.depositAddress.findUnique({ where: { network_address: { network, address } } });
      if (clash) {
        if (clash.userId === userId) return clash;
        continue; // another user's row at this index: take the next slot
      }
      try { return await prisma.depositAddress.create({ data: { userId, network, asset, address, derivationIndex: idx } }); }
      catch { const winner = await prisma.depositAddress.findFirst({ where: { network, address } }); if (winner && winner.userId === userId) return winner; }
    }
    throw new Error('Fresh privacy deposit address allocation failed after retries');
  }
  async discoverOutgoingTx(args: { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date; correlationId?: string; expectedTxHash?: string }) {
    const { discoverOutgoingTx } = await import('./discovery.js');
    return discoverOutgoingTx(args);
  }
  /** True only when the error positively proves nothing was broadcast (see discovery.ts). */
  isDefiniteNoBroadcast(err: unknown): boolean {
    const e: any = err;
    const code = String(e?.code ?? '');
    const msg = String(e?.message ?? err ?? '');
    const definiteCodes = new Set(['INVALID_ADDRESS', 'INVALID_AMOUNT', 'AMOUNT_TOO_LARGE', 'UNSUPPORTED', 'UNSUPPORTED_ASSET', 'INSUFFICIENT_FUNDS', 'CORRELATION_PAYLOAD_MISMATCH', 'INVALID_DESTINATION', 'TX_HASH_ALREADY_RECORDED', 'TX_NOT_AUTHORIZED', 'APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'DAILY_LIMIT_EXCEEDED', 'AUTHORIZATION_REQUIRED', 'AUTHORIZATION_USED', 'AUTHORIZATION_EXPIRED', 'AUTHORIZATION_PAYLOAD_MISMATCH']);
    if (definiteCodes.has(code)) return true;
    if (e?.status === 400 && code !== 'BROADCAST_FAILED') return true;
    return /requires SIGNER_ENABLED|WALLET_MASTER_SECRET not configured|SIGNER_URL is not configured|Invalid destination|exceeds signer per-send|Insufficient funds|did not return a real on-chain tx hash|escrow release requires/i.test(msg);
  }
}
export const walletService = new WalletService();
