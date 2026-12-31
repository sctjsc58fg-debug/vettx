import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { Network, AssetCode, Prisma } from '@prisma/client';
import { normalizeTxHash } from '../utils/txHash.js';

/**
 * RPC watcher: polls for incoming transfers to shared deposit addresses and
 * enqueues PROCESS_DEPOSIT / PROCESS_TOPUP jobs (webhook alternative).
 * - EVM (Sepolia/Ethereum/BSC): eth_getLogs Transfer + native Transfer scan over recent blocks.
 * - Solana: getSignaturesForAddress per deposit address, verified via ChainService.
 * - BTC: Esplora address txs. XRP: account_tx. XMR: wallet-RPC get_transfers (in).
 * Dedupe is DB-enforced: jobs carry txHash and creditTopUp/processVerifiedDeposit
 * check the unique ledger idempotency key + DepositIntent @@unique([network,txHash])
 * inside their transactions, so overlapping scans can never double-credit.
 * Matching (order vs top-up, amount tiers) happens in EscrowService.matchAndCredit.
 */
function scaleDownLocal(raw: bigint, decimals: number): string {
  const neg = raw < 0n; const a = neg ? -raw : raw; const base = 10n ** BigInt(decimals);
  const w = a / base; const f = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + w.toString() + (f ? '.' + f : '');
}
async function rpcJson(url: string, body: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error('RPC HTTP ' + r.status); return r.json();
}
export interface DetectedTransfer { txHash: string; network: Network; asset: AssetCode; toAddress: string; receivedAmount: string; confirmations: number; }

export class DepositWatcher {
  private lastBlock: Record<string, number> = {}; // in-memory mirror; WatcherCursor row is the durable source
  private async readCursor(key: string): Promise<number | null> {
    try { const r = await prisma.watcherCursor.findUnique({ where: { key } }); return r ? Number(r.cursor.toString()) : null; } catch { return this.lastBlock[key] ?? null; }
  }
  private async writeCursor(key: string, value: number) {
    this.lastBlock[key] = value;
    try { await prisma.watcherCursor.upsert({ where: { key }, update: { cursor: value }, create: { key, cursor: value } }); } catch { /* in-memory still advances this process */ }
  }
  /**
   * Cursor (keyset) pagination over ALL active deposit addresses for a
   * network/asset. The previous fixed-size `take` (1000 EVM / 200 others)
   * meant addresses past the cap were never considered: for the EVM block
   * scanner that was permanent loss (the block cursor advanced past blocks
   * where an uncapped address received funds), and for the account-based
   * scanners it starved those addresses indefinitely. Keyset paging by
   * (createdAt, id) is stable under inserts — new addresses created during
   * a scan sort after the cursor and are picked up on a later page/tick,
   * never skipped — and each page is a bounded query.
   */
  private async findAllDepositAddresses(
    where: Prisma.DepositAddressWhereInput,
    pageSize = 200,
  ): Promise<Array<{ id: string; address: string; network: Network; asset: AssetCode; createdAt: Date }>> {
    const out: Array<{ id: string; address: string; network: Network; asset: AssetCode; createdAt: Date }> = [];
    let after: { createdAt: Date; id: string } | null = null;
    for (;;) {
      const keyset: Prisma.DepositAddressWhereInput = after
        ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }
        : {};
      const rows = await prisma.depositAddress.findMany({
        where: { AND: [where, keyset] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: pageSize,
        select: { id: true, address: true, network: true, asset: true, createdAt: true },
      });
      if (rows.length === 0) break;
      out.push(...rows);
      if (rows.length < pageSize) break;
      const last = rows[rows.length - 1];
      if (!last) break;
      after = { createdAt: last.createdAt, id: last.id };
    }
    return out;
  }
  async scanEvm(network: Network, asset: AssetCode): Promise<number> {
    // Native-only detection: scan block transactions for transfers TO our deposit
    // addresses (native transfers emit no Transfer logs, so eth_getLogs token scans
    // cannot detect them). Bounded per tick; lastBlock advances only over scanned
    // blocks so a lagging watcher catches up on subsequent ticks. Downstream
    // ChainService re-verifies every candidate before any credit.
    const { rpcUrlFor } = await import('../config/networks.js');
    const rpc = rpcUrlFor(network); if (!rpc) return 0;
    const headRes = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
    const head = parseInt(headRes?.result ?? '0x0', 16);
    const fromBlock = Math.max(0, head - env.DEPOSIT_SCAN_BLOCKS);
    const key = network + ':native';
    const saved = await this.readCursor(key);
    const prev = saved ?? this.lastBlock[key] ?? fromBlock;
    // Never scan older than the window, but a persisted cursor behind the
    // window still rescans the window (bounded by MAX_BLOCKS_PER_TICK).
    const start = Math.max(fromBlock, prev);
    const addrs = await this.findAllDepositAddresses({ network, asset, isActive: true }, 1000); // complete set: block cursor must never advance past unscanned addresses
    if (!addrs.length) return 0;
    const wanted = new Set(addrs.map((a) => a.address.toLowerCase()));
    let found = 0;
    const MAX_BLOCKS_PER_TICK = 1000;
    let scannedTo = start - 1;
    for (let n = start; n <= head && n < start + MAX_BLOCKS_PER_TICK; n++) {
      const blockRes = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), true] });
      const txs: any[] = blockRes?.result?.transactions ?? [];
      for (const tx of txs) {
        const to = String(tx?.to ?? '').toLowerCase();
        if (!to || !wanted.has(to) || !tx?.hash) continue;
        await this.enqueueDetected({ txHash: String(tx.hash), network, asset, toAddress: to, receivedAmount: '0', confirmations: 0 }); found++;
      }
      scannedTo = n;
    }
    await this.writeCursor(key, scannedTo + 1);
    return found;
  }
  async enqueueDetected(t: DetectedTransfer): Promise<void> {
    // Canonical hash only (utils/txHash.ts): rescans of the same tx in a
    // different case must coalesce to one job / one credit. Malformed
    // candidates are dropped here; ChainService re-validates downstream.
    try { t = { ...t, txHash: normalizeTxHash(t.network, t.txHash) }; } catch { return; }
    const { jobService } = await import('./job.service.js');
    await jobService.enqueue('DEPOSIT_SCAN_TRANSFER', { ...t }, 'scan:' + t.network + ':' + t.txHash);
  }
  /**
   * Re-drive CONFIRMING intents from the DB (credited once their tx crosses
   * the confirmation threshold). Runs on the watcher tick so a below-
   * threshold EVM deposit credits within one scan interval even if its
   * scan job was lost; the reconciler sweep is the slower backstop.
   */
  async redriveConfirming(): Promise<number> {
    try {
      const { EscrowService } = await import('./escrow.service.js');
      const r = await new EscrowService().sweepConfirmingDeposits(100);
      return r.credited + r.failed;
    } catch { return 0; }
  }
  async scanAll(): Promise<number> {
    if (env.CHAIN_PROVIDER !== 'real') return 0;
    let n = 0;
    const evm: Array<[Network, AssetCode]> = [[Network.SEPOLIA, AssetCode.ETH], [Network.ETHEREUM, AssetCode.ETH], [Network.BSC, AssetCode.BNB]];
    for (const [net, asset] of evm) { try { n += await this.scanEvm(net, asset); } catch { /* RPC outage: retry next tick */ } }
    try { n += await this.scanSolana(); } catch {}
    try { n += await this.scanBtc(); } catch {}
    try { n += await this.scanXrp(); } catch {}
    try { n += await this.scanXmr(); } catch {}
    try { n += await this.scanTron(); } catch {}
    // Process freshly enqueued scan transfers promptly (worker role), then
    // re-drive any CONFIRMING rows the cursor has already passed.
    try { const { jobService } = await import('./job.service.js'); await jobService.drain(50); } catch {}
    try { n += await this.redriveConfirming(); } catch {}
    return n;
  }
  async scanSolana(): Promise<number> {
    const { rpcUrlFor } = await import('../config/networks.js');
    // Per-network RPC + per-network address rows: SOLANA and SOLANA_DEVNET
    // share derived addresses, so scanning both networks' rows against ONE
    // RPC enqueued the same cluster's tx under both networks (double credit).
    let found = 0;
    // Genesis-pin each Solana RPC before scanning it: if an operator points
    // SOLANA at a devnet endpoint (or vice versa), scanning that RPC would
    // enqueue the other cluster's signatures under this network and the
    // (correctly pinned) verifier would still refuse them -- but enqueuing
    // at all is the double-credit smell, so skip the mismatched network.
    const { assertSolanaCluster } = await import('./chain.service.js');
    for (const net of [Network.SOLANA, Network.SOLANA_DEVNET]) {
      const rpc = rpcUrlFor(net); if (!rpc) continue;
      try { await assertSolanaCluster(rpc, net); } catch { continue; }
      const addrs = await this.findAllDepositAddresses({ network: net, asset: AssetCode.SOL, isActive: true });
      for (const a of addrs) {
        const res = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: [a.address, { limit: 20 }] }).catch(() => null);
        for (const s of res?.result ?? []) { if (s?.confirmationStatus !== 'confirmed' && s?.confirmationStatus !== 'finalized') continue; if (s?.err != null) continue; /* failed tx: no lamports moved; ChainService also rejects on meta.err + genesis pin */ await this.enqueueDetected({ txHash: String(s.signature), network: a.network, asset: AssetCode.SOL, toAddress: a.address, receivedAmount: '0', confirmations: 0 }); found++; }
      }
    }
    return found;
  }
  async scanBtc(): Promise<number> {
    const esplora = (process.env.ESPLORA_API_URL || env.ESPLORA_API_URL || '').replace(/\/$/, ''); if (!esplora) return 0;
    const addrs = await this.findAllDepositAddresses({ network: Network.BITCOIN, isActive: true });
    let found = 0;
    for (const a of addrs) {
      const r = await fetch(esplora + '/address/' + a.address + '/txs', { signal: AbortSignal.timeout(15_000) }); if (!r.ok) continue;
      const txs = (await r.json()) as any[];
      for (const t of txs) {
        if (!t?.status?.confirmed) continue;
        // Reliable per-address net: outputs paying this address minus inputs spending
        // from it (change/outgoing). Only a net-positive tx is an incoming deposit;
        // ChainService re-verifies authoritatively before any credit.
        let paidSat = 0n; let spentSat = 0n;
        for (const v of (t.vout ?? []) as any[]) if (v?.scriptpubkey_address === a.address) paidSat += BigInt(v.value ?? 0);
        for (const v of (t.vin ?? []) as any[]) if (v?.prevout?.scriptpubkey_address === a.address) spentSat += BigInt(v.prevout?.value ?? 0);
        const netSat = paidSat - spentSat;
        if (netSat <= 0n) continue;
        await this.enqueueDetected({ txHash: String(t.txid), network: Network.BITCOIN, asset: AssetCode.BTC, toAddress: a.address, receivedAmount: scaleDownLocal(netSat, 8), confirmations: Number(t.status?.confirmations ?? 0) }); found++;
      }
    }
    return found;
  }
  async scanXrp(): Promise<number> {
    const { rpcUrlFor } = await import('../config/networks.js');
    const rpc = rpcUrlFor(Network.XRP); if (!rpc) return 0;
    const addrs = await this.findAllDepositAddresses({ network: Network.XRP, isActive: true });
    let found = 0;
    for (const a of addrs) {
      const res0 = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'account_tx', params: [{ account: a.address, limit: 20, forward: false }] }).catch(() => null);
      for (const t of res0?.result?.transactions ?? []) { const hash = String(t?.tx?.hash ?? ''); if (!hash) continue; const meta = t?.meta; const code = String(meta?.TransactionResult ?? ''); if (code && code !== 'tesSUCCESS') continue; /* failed/partial in validated ledger: downstream ChainService also requires tesSUCCESS + DeliveredAmount */ await this.enqueueDetected({ txHash: hash, network: Network.XRP, asset: AssetCode.XRP, toAddress: a.address, receivedAmount: '0', confirmations: 1 }); found++; }
    }
    return found;
  }
  async scanXmr(): Promise<number> {
    const url = process.env.XMR_WALLET_RPC_URL || env.XMR_WALLET_RPC_URL; if (!url) return 0;
    // Wallet RPC is the only reliable XMR source: it decrypts amount + subaddress per
    // transfer. Skip double-spends; downstream re-verifies via get_transfer_by_txid.
    const res = await rpcJson(url, { jsonrpc: '2.0', id: 1, method: 'get_transfers', params: { in: true, out: false, pending: true, available: true, failed: false } });
    let found = 0;
    for (const t of res?.result?.in ?? []) {
      const hash = String(t.txid ?? ''); if (!hash || t.double_spend_seen) continue;
      await this.enqueueDetected({ txHash: hash, network: Network.MONERO, asset: AssetCode.XMR, toAddress: String(t.address ?? ''), receivedAmount: scaleDownLocal(BigInt(t.amount ?? 0), 12), confirmations: Number(t.confirmations ?? 0) }); found++;
    }
    return found;
  }
  async scanTron(): Promise<number> {
    const { rpcUrlFor } = await import('../config/networks.js');
    const rpc = (rpcUrlFor(Network.TRON) ?? '').replace(/\/$/, ''); if (!rpc) return 0;
    const addrs = await this.findAllDepositAddresses({ network: Network.TRON, asset: AssetCode.TRX, isActive: true });
    let found = 0;
    for (const a of addrs) {
      const res = await fetch(rpc + '/v1/accounts/' + encodeURIComponent(a.address) + '/transactions?limit=20&only_confirmed=true&onlyTo=true', { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (!res?.ok) continue;
      const body: any = await res.json().catch(() => null);
      for (const t of body?.data ?? []) {
        const hash = String(t?.txID ?? ''); if (!hash) continue;
        // only_confirmed+onlyTo already scopes this to inbound confirmed
        // transfers; when a ret block is present it must be SUCCESS
        // (failed transfers move no coins -- ChainService re-verifies too).
        const ret = String(t?.contractRet ?? t?.ret?.[0]?.contractRet ?? ''); if (ret && ret !== 'SUCCESS') continue;
        if (t?.raw_data?.contract?.some?.((c: any) => c?.type && c.type !== 'TransferContract')) continue;
        await this.enqueueDetected({ txHash: hash, network: Network.TRON, asset: AssetCode.TRX, toAddress: a.address, receivedAmount: '0', confirmations: Number((t?.blockNumber ?? t?.raw_data?.blockNumber) ? 1 : 0) }); found++;
      }
    }
    return found;
  }
}
export const depositWatcher = new DepositWatcher();
