import { Network, AssetCode } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { NETWORK_ASSETS } from '../config/networks.js';
import { ValidationError } from '../utils/errors.js';
import { deriveRealAddress } from '../utils/address.js';
import { sendFromUserWallet, hotAddressForUser } from '../utils/signer.js';
import { chainService, type VerifiedTx } from './chain.service.js';
import { createPublicClient, http, formatUnits } from 'viem';
import { sepolia, mainnet, bsc } from 'viem/chains';
import { rpcUrlFor } from '../config/networks.js';
import { parseDecimalToBigInt } from '../utils/money.js';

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
  /** Best-effort on-chain discovery of a tx broadcast after a crash before the DB was updated. */
  discoverOutgoingTx(args: { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date }): Promise<string | null>;
}
async function xmrWalletRpcAddress(index: number): Promise<string> {
  const url = env.XMR_WALLET_RPC_URL; if (!url) throw new Error('MONERO real addresses require XMR_WALLET_RPC_URL (monero-wallet-rpc get_address)');
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'get_address', params: { account_index: 0, address_index: index } }) });
  if (!r.ok) throw new Error('XMR wallet RPC HTTP ' + r.status);
  const j: any = await r.json(); const addr = j?.result?.address; if (!addr) throw new Error('XMR wallet RPC returned no address'); return String(addr);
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
  /**
   * Best-effort scan of recent EVM blocks for an outgoing transfer from the
   * user's derived address to the withdrawal destination. If the RPC cannot
   * prove the transfer, returns null and reconciliation safely marks the
   * withdrawal FAILED + reverses the ledger debit (never double-broadcasts).
   */
  async discoverOutgoingTx(a: { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date }): Promise<string | null> {
    if (a.network !== Network.SEPOLIA && a.network !== Network.ETHEREUM && a.network !== Network.BSC) return null;
    const rpc = rpcUrlFor(a.network); if (!rpc) return null;
    const chain = a.network === Network.SEPOLIA ? sepolia : a.network === Network.BSC ? bsc : mainnet;
    const client = createPublicClient({ chain, transport: http(rpc) });
    const from = hotAddressForUser(a.userId, a.network, a.asset, 0).toLowerCase();
    const to = a.toAddress.toLowerCase();
    const target = parseDecimalToBigInt(a.amount);
    let latest: bigint;
    try { latest = await client.getBlockNumber(); } catch { return null; }
    const start = latest > 120n ? latest - 120n : 0n;
    for (let blockNo = latest; blockNo >= start; blockNo--) {
      let block: any;
      try { block = await client.getBlock({ blockNumber: blockNo, includeTransactions: true }); } catch { continue; }
      for (const tx of (block?.transactions ?? []) as any[]) {
        if (typeof tx === 'string') continue;
        if (String(tx.from ?? '').toLowerCase() !== from) continue;
        if (String(tx.to ?? '').toLowerCase() !== to) continue;
        if (Number(tx.timestamp ?? 0) > 0 && Number(tx.timestamp) * 1000 < a.after.getTime()) continue;
        try { if (parseDecimalToBigInt(formatUnits(tx.value, 18)) === target) return String(tx.hash); } catch { /* skip */ }
      }
    }
    return null;
  }
}
export function activeProvider(): WalletProvider { return new RealWalletProvider(); }
export class WalletService {
  constructor(private provider: WalletProvider = activeProvider()) {}
  get providerRef() { return this.provider; }
  setProvider(p: WalletProvider) { this.provider = p; }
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
      for (let attempt = 0; attempt < 8; attempt++) {
        const again = await prisma.depositAddress.findFirst({ where: { userId, network, asset, isActive: true } });
        if (again) return again;
        const max = await prisma.depositAddress.aggregate({ where: { network }, _max: { derivationIndex: true } });
        const idx = (max._max.derivationIndex ?? -1) + 1;
        const address = await this.provider.deriveAddress(userId, network, asset, idx);
        try { return await prisma.depositAddress.create({ data: { userId, network, asset, address, derivationIndex: idx } }); }
        catch { const winner = await prisma.depositAddress.findFirst({ where: { network, address } }); if (winner && winner.userId === userId) return winner; /* collision with another user's idx: retry with next */ }
      }
      throw new Error('XMR subaddress allocation failed after retries');
    }
    const address = await this.provider.deriveAddress(userId, network, asset, 0);
    try { return await prisma.depositAddress.create({ data: { userId, network, asset, address, derivationIndex: 0 } }); }
    catch { const winner = await prisma.depositAddress.findFirst({ where: { network, address } }); if (winner) return winner; throw new Error('deposit address creation failed'); }
  }
  async freshDepositAddress(userId: string, network: Network, asset: AssetCode) {
    // Shared-address model: one deposit address per user/network/asset; intents differentiate orders/top-ups.
    return this.getOrCreateDepositAddress(userId, network, asset);
  }
  async discoverOutgoingTx(args: { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date }) {
    return this.provider.discoverOutgoingTx(args);
  }
}
export const walletService = new WalletService();
