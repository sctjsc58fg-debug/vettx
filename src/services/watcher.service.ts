import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { Network, AssetCode, Prisma, DepositStatus } from '@prisma/client';
import { normalizeTxHash } from '../utils/txHash.js';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * Deposit discovery. Detection is ONLY a hint: every candidate is enqueued as
 * DEPOSIT_SCAN_TRANSFER and EscrowService.handleScanTransfer -> ChainService
 * re-verifies on-chain and credits via unique ledger/intent keys. Overlapping
 * scans and webhooks therefore cannot double-credit.
 *
 * Cost model (free-tier friendly):
 *  - Event-driven first: Alchemy Address Activity webhooks
 *    (POST /api/escrow/webhooks/alchemy) and user claim-deposit enqueue exact
 *    tx hashes. Steady-state cost is O(deposits), not O(users).
 *  - High-frequency polling watches only the "hot set": addresses with an open
 *    PENDING/CONFIRMING DepositIntent or one credited inside
 *    DEPOSIT_HOT_WINDOW_SEC, plus the shared pool hot-wallet addresses.
 *  - A slow full sweep (DEPOSIT_FULL_SWEEP_INTERVAL_SEC) over ALL active
 *    addresses remains as a safety net for dormant/no-intent deposits.
 *  - Chain scans run concurrently with bounded concurrency and per-chain
 *    exponential backoff on RPC failure so one slow chain cannot stall others.
 */
type AddressRow = { id: string; address: string; network: Network; asset: AssetCode; createdAt: Date };
type WatchedAddresses = { rows: AddressRow[]; complete: boolean };

function scaleDownLocal(raw: bigint, decimals: number): string {
  const neg = raw < 0n; const a = neg ? -raw : raw; const base = 10n ** BigInt(decimals);
  const w = a / base; const f = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + w.toString() + (f ? '.' + f : '');
}
async function rpcJson(url: string, body: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error('RPC HTTP ' + r.status);
  const j: any = await r.json();
  if (j?.error) throw new Error('RPC error ' + String(j.error?.code ?? '') + ': ' + String(j.error?.message ?? 'unknown'));
  return j;
}
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx] as T); }
  });
  await Promise.all(workers);
  return out;
}
export interface DetectedTransfer { txHash: string; network: Network; asset: AssetCode; toAddress: string; receivedAmount: string; confirmations: number; outputIndex?: number; }

export class DepositWatcher {
  private lastBlock: Record<string, number> = {}; // in-memory mirror; WatcherCursor row is the durable source
  private backoffUntil: Record<string, number> = {};
  private hotAddrCache = new Map<string, { at: number; rows: AddressRow[] }>();
  private lastFullSweepAt = 0;
  private fullSweepActive = false;
  private scanning = false;
  // Identity for the scan-leader lease (one leader per shard).
  private readonly instanceId: string = (env.WATCHER_INSTANCE_ID || (hostname() + ':' + process.pid + ':' + randomUUID())).slice(0, 200);

  private async readCursor(key: string): Promise<number | null> {
    try { const r = await prisma.watcherCursor.findUnique({ where: { key } }); return r ? Number(r.cursor.toString()) : null; } catch { return this.lastBlock[key] ?? null; }
  }
  private async writeCursor(key: string, value: number) {
    this.lastBlock[key] = value;
    try { await prisma.watcherCursor.upsert({ where: { key }, update: { cursor: value }, create: { key, cursor: value } }); } catch { /* in-memory still advances this process */ }
  }
  private cooldown(key: string): boolean { return (this.backoffUntil[key] ?? 0) > Date.now(); }
  private noteRpcFailure(key: string) {
    const prev = Math.max(0, (this.backoffUntil[key] ?? 0) - Date.now());
    const ms = Math.min(5 * 60_000, Math.max(15_000, prev * 2 || 15_000));
    this.backoffUntil[key] = Date.now() + ms;
  }
  private noteRpcSuccess(key: string) { delete this.backoffUntil[key]; }
  private fullSweepDue(): boolean {
    const every = Math.max(60, env.DEPOSIT_FULL_SWEEP_INTERVAL_SEC) * 1000;
    if (Date.now() - this.lastFullSweepAt < every) return false;
    this.lastFullSweepAt = Date.now();
    return true;
  }

  // ---- Scan sharding + single-leader lease + stale intent expiry ----

  /** Number of address shards (1 = every address on this process). */
  private shardCount(): number { return Math.max(1, env.DEPOSIT_SCAN_SHARD_COUNT); }
  private shardIndex(): number { return env.DEPOSIT_SCAN_SHARD_INDEX % this.shardCount(); }

  /**
   * Stable address -> shard assignment: a pure function of (network, address),
   * so every shard agrees on the partition with no coordination, and the union
   * of all shards is exactly the watched set (no gaps, no overlaps) even as new
   * addresses are added. Network is part of the key because SOL and
   * SOLANA_DEVNET share derived addresses.
   */
  private isOwnShard(a: Pick<AddressRow, 'network' | 'address'>): boolean {
    const n = this.shardCount();
    if (n <= 1) return true;
    const h = createHash('sha256').update(a.network + ':' + a.address).digest('hex').slice(0, 8);
    return parseInt(h, 16) % n === this.shardIndex();
  }

  /**
   * Per-shard cursor key. Each shard only looks for its own addresses, so it
   * must keep its own cursor; sharing one would let shard A's block progress
   * skip blocks that shard B's addresses still needed.
   */
  private cursorKeyFor(base: string): string {
    const n = this.shardCount();
    return n <= 1 ? base : base + ':shard' + this.shardIndex() + 'of' + n;
  }

  private leaderKey(): string {
    const n = this.shardCount();
    return n <= 1 ? 'deposit-scan' : 'deposit-scan:' + this.shardIndex() + '/' + n;
  }

  /**
   * Become (or stay) the single scan leader for this shard. One lease row per
   * shard: only the holder with an unexpired lease scans, so API/worker
   * replicas never run duplicate scan ticks. The lease is renewed on every
   * tick and expires WATCHER_LEADER_TTL_SEC after the last one, so a crashed
   * leader is replaced automatically. DB errors fail closed (skip the tick)
   * rather than risk duplicate scans.
   */
  async acquireLeadership(): Promise<boolean> {
    if (!env.WATCHER_LEADER_ELECTION) return true;
    const ttl = Math.max(30, env.WATCHER_LEADER_TTL_SEC);
    try {
      const rows = await prisma.$queryRaw<Array<{ holder: string }>>(Prisma.sql`
        INSERT INTO "WatcherLeader" ("id", "holder", "expiresAt", "updatedAt")
        VALUES (${this.leaderKey()}, ${this.instanceId}, NOW() + (${ttl} * INTERVAL '1 second'), NOW())
        ON CONFLICT ("id") DO UPDATE
          SET "holder" = EXCLUDED."holder", "expiresAt" = EXCLUDED."expiresAt", "updatedAt" = NOW()
          WHERE "WatcherLeader"."expiresAt" < NOW() OR "WatcherLeader"."holder" = EXCLUDED."holder"
        RETURNING "holder"`);
      return rows.length > 0 && rows[0]?.holder === this.instanceId;
    } catch { return false; }
  }

  /** Drop the lease on shutdown so another replica can take over immediately. */
  async releaseLeadership(): Promise<void> {
    try { await prisma.watcherLeader.deleteMany({ where: { id: this.leaderKey(), holder: this.instanceId } }); } catch { /* best effort */ }
  }

  /**
   * Expire PENDING deposit intents whose payment window has passed, so stale
   * intents (especially POOL ones, which hold a tag slot) are released on
   * scan ticks even if the reconciler has not run yet. Idempotent; only
   * PENDING rows are expired (CONFIRMING has a seen tx and is handled by the
   * confirming sweep).
   */
  async expireStaleIntents(): Promise<number> {
    try {
      const r = await prisma.depositIntent.updateMany({
        where: { status: DepositStatus.PENDING, expiresAt: { lt: new Date() } },
        data: { status: DepositStatus.EXPIRED, failureReason: 'deposit window expired without a detected payment' },
      });
      return r.count;
    } catch { return 0; }
  }

  /**
   * Keyset (createdAt, id) pagination over ALL active deposit addresses.
   * Stable under inserts: new addresses sort after the cursor and are picked
   * up on a later page/tick, never skipped. Used on the slow full sweep so
   * dormant addresses cannot be permanently missed.
   */
  private async findAllDepositAddresses(
    where: Prisma.DepositAddressWhereInput,
    pageSize = 200,
  ): Promise<AddressRow[]> {
    const out: AddressRow[] = [];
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

  /**
   * Hot-set addresses for normal ticks: addresses referenced by open
   * PENDING/CONFIRMING intents or credited recently, plus shared pool rows.
   * Bounded and indexed; collapses steady-state work to O(active intents).
   */
  private async findHotDepositAddresses(
    where: Prisma.DepositAddressWhereInput,
    pageSize = 1000,
  ): Promise<AddressRow[]> {
    const cacheKey = JSON.stringify(where);
    const cached = this.hotAddrCache.get(cacheKey);
    const ttlMs = Math.max(2, Math.min(env.DEPOSIT_SCAN_INTERVAL_SEC, 10)) * 1000;
    if (cached && Date.now() - cached.at < ttlMs) return cached.rows;

    const recent = new Date(Date.now() - Math.max(60, env.DEPOSIT_HOT_WINDOW_SEC) * 1000);
    // where is a DepositAddress filter; only plain enum values carry over to
    // the DepositIntent filter (filter-object forms stay on the address query).
    const intentWhere: Prisma.DepositIntentWhereInput = {
      ...(typeof where.network === 'string' ? { network: where.network as Network } : {}),
      ...(typeof where.asset === 'string' ? { asset: where.asset as AssetCode } : {}),
      depositAddressId: { not: null },
      OR: [
        { status: { in: [DepositStatus.PENDING, DepositStatus.CONFIRMING] } },
        { status: DepositStatus.CREDITED, creditedAt: { gte: recent } },
      ],
    };
    const ids = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const rows = await prisma.depositIntent.findMany({
        where: intentWhere,
        select: { id: true, depositAddressId: true },
        orderBy: { id: 'asc' },
        take: pageSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!rows.length) break;
      for (const r of rows) if (r.depositAddressId) ids.add(r.depositAddressId);
      if (rows.length < pageSize) break;
      cursor = rows[rows.length - 1]?.id;
      if (!cursor || ids.size >= 5000) break; // hard cap; full sweep is the backstop
    }
    const idList = Array.from(ids);
    const out: AddressRow[] = [];
    for (let i = 0; i < idList.length; i += 500) {
      const chunk = idList.slice(i, i + 500);
      const rows = await prisma.depositAddress.findMany({
        where: { AND: [where, { id: { in: chunk } }] },
        select: { id: true, address: true, network: true, asset: true, createdAt: true },
      });
      out.push(...rows);
    }
    // Shared pool hot-wallet rows are few but critical; include them on every tick.
    const poolRows = await prisma.depositAddress.findMany({
      where: { AND: [where, { userId: '__pool__' }] },
      select: { id: true, address: true, network: true, asset: true, createdAt: true },
    }).catch(() => []);
    const seen = new Set(out.map((r) => r.id));
    for (const r of poolRows) if (!seen.has(r.id)) out.push(r);
    this.hotAddrCache.set(cacheKey, { at: Date.now(), rows: out });
    return out;
  }

  private async findWatchedAddresses(where: Prisma.DepositAddressWhereInput): Promise<WatchedAddresses> {
    // Shard the watched set after loading: this process only scans addresses
    // assigned to its shard (all addresses when shard count is 1). The full
    // sweep still loads every address so keyset paging is unaffected.
    if (this.fullSweepActive) {
      const rows = await this.findAllDepositAddresses(where, 1000);
      return { rows: rows.filter((a) => this.isOwnShard(a)), complete: true };
    }
    const rows = await this.findHotDepositAddresses(where, 1000);
    return { rows: rows.filter((a) => this.isOwnShard(a)), complete: false };
  }

  private async scanAddresses(
    key: string,
    where: Prisma.DepositAddressWhereInput,
    fn: (a: AddressRow) => Promise<number>,
  ): Promise<number> {
    if (this.cooldown(key)) return 0;
    try {
      const watched = await this.findWatchedAddresses(where);
      if (!watched.rows.length) { this.noteRpcSuccess(key); return 0; }
      const results = await mapLimit(watched.rows, env.DEPOSIT_SCAN_CONCURRENCY, (a) => fn(a).catch(() => 0));
      this.noteRpcSuccess(key);
      return results.reduce((acc, v) => acc + v, 0);
    } catch { this.noteRpcFailure(key); return 0; }
  }

  /**
   * Alchemy Transfers-API fallback (primary path when the effective RPC is
   * Alchemy): one indexed alchemy_getAssetTransfers query per HOT address for
   * native inbound transfers in the cursor window — O(hot addresses), no
   * full-block walks, no eth_getBlockByNumber(full txs). Advances the same
   * durable cursor as the block walk. Falls back to the block walk when the
   * RPC is not Alchemy, when DEPOSIT_EVM_SCAN_MODE=block, or when the
   * Transfers API errors (429 included) — the next tick retries.
   */
  private async scanEvmViaAlchemy(
    rpc: string, network: Network, asset: AssetCode, key: string,
    rows: AddressRow[], complete: boolean,
  ): Promise<number> {
    const headRes = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
    const head = parseInt(headRes?.result ?? '0x0', 16);
    const lag = Math.max(0, env.DEPOSIT_EVM_CONFIRMATION_LAG);
    const safeHead = Math.max(0, head - lag);
    const cursorKey = this.cursorKeyFor(complete ? key : key + ':alchemy-hot');
    const saved = await this.readCursor(cursorKey);
    const fromBlock = Math.max(0, safeHead - env.DEPOSIT_SCAN_BLOCKS);
    const start = Math.max(fromBlock, saved ?? fromBlock);
    if (start > safeHead) { await this.writeCursor(cursorKey, safeHead + 1); return 0; }
    const toBlock = '0x' + safeHead.toString(16);
    const cap = Math.max(1, Math.min(env.DEPOSIT_EVM_TRANSFERS_PER_ADDRESS, 10000));
    let found = 0;
    const seen = new Set<string>();
    // Hot set only for the indexed path by default; the full sweep (complete)
    // uses the same per-address queries but over every active address — still
    // far cheaper than a block walk, and bounded by DEPOSIT_SCAN_CONCURRENCY.
    await mapLimit(rows, env.DEPOSIT_SCAN_CONCURRENCY, async (a) => {
      let pageKey: string | undefined;
      let budget = cap;
      for (;;) {
        const params: Record<string, unknown> = {
          fromBlock: '0x' + start.toString(16), toBlock,
          toAddress: a.address, category: ['external', 'internal'],
          excludeZeroValue: true, withMetadata: false,
          maxCount: '0x' + Math.min(1000, budget).toString(16),
          ...(pageKey ? { pageKey } : {}),
        };
        const res: any = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'alchemy_getAssetTransfers', params: [params] });
        const transfers: any[] = Array.isArray(res?.result?.transfers) ? res.result.transfers : [];
        pageKey = res?.result?.pageKey ? String(res.result.pageKey) : undefined;
        for (const t of transfers) {
          const hash = String(t?.hash ?? '');
          const to = String(t?.to ?? a.address).toLowerCase();
          if (!hash) continue;
          const cat = String(t?.category ?? 'external').toLowerCase();
          if (cat !== 'external' && cat !== 'internal') continue;
          const contract = t?.rawContract?.address;
          if (contract && String(contract).trim() !== '') continue; // native only
          const dedupe = hash.toLowerCase() + ':' + to;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          await this.enqueueDetected({ txHash: hash, network, asset, toAddress: to, receivedAmount: '0', confirmations: 0 });
          found++;
        }
        budget -= transfers.length;
        if (!pageKey || budget <= 0 || transfers.length === 0) break;
      }
      return 0;
    });
    await this.writeCursor(cursorKey, safeHead + 1);
    return found;
  }

  async scanEvm(network: Network, asset: AssetCode): Promise<number> {
    // Native-only detection: native transfers emit no ERC-20 Transfer logs.
    // Primary path: Alchemy Address Activity webhooks (real-time). Backstop:
    // Alchemy Transfers API over the hot set (scanEvmViaAlchemy) when the RPC
    // is Alchemy; otherwise the bounded eth_getBlockByNumber(full txs) walk.
    // Hot ticks use a separate cursor so they never advance the full-sweep
    // cursor past dormant addresses.
    const { rpcProvidersRotating, advanceRpcRotation, isRpcRateLimitError, noteRpcRateLimited, noteRpcFailureForUrl, noteRpcSuccessForUrl } = await import('../config/networks.js');
    const { isAlchemyRpcUrl } = await import('../config/alchemy.js');
    // Providers rotate per tick (Alchemy <-> QuickNode <-> explicit pin), so
    // consecutive scans spread quota. The Alchemy Transfers API is only ever
    // called on an Alchemy URL (gated by isAlchemyRpcUrl below); a QuickNode
    // tick uses the block-walk path. A 429/outage cools THAT provider down
    // (per-provider, in networks.ts) so the next tick lands on the other one;
    // the watcher-level chain cooldown below still backstops total outages.
    const onRpcError = (urlUsed: string, e: unknown) => {
      try { if (isRpcRateLimitError(e)) noteRpcRateLimited(network, urlUsed); else noteRpcFailureForUrl(network, urlUsed); } catch { /* bookkeeping only */ }
    };
    const providers = rpcProvidersRotating(network);
    advanceRpcRotation(network);
    const rpc = providers[0]?.url; if (!rpc) return 0;
    const key = network + ':native';
    if (this.cooldown(key)) return 0;
    try {
      const watched = await this.findWatchedAddresses({ network, asset, isActive: true });
      if (!watched.rows.length) { this.noteRpcSuccess(key); return 0; }
      const mode = env.DEPOSIT_EVM_SCAN_MODE;
      const useAlchemy = mode === 'alchemy' || (mode === 'auto' && isAlchemyRpcUrl(rpc));
      if (useAlchemy) {
        try {
          const n = await this.scanEvmViaAlchemy(rpc, network, asset, key, watched.rows, watched.complete);
          try { noteRpcSuccessForUrl(network, rpc); } catch {}
          this.noteRpcSuccess(key);
          return n;
        } catch (e) { onRpcError(rpc, e); /* fall through to the block walk below */ }
      }
      const wanted = new Set(watched.rows.map((a) => a.address.toLowerCase()));
      const headRes = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
      const head = parseInt(headRes?.result ?? '0x0', 16);
      const cursorKey = this.cursorKeyFor(watched.complete ? key : key + ':hot');
      const saved = await this.readCursor(cursorKey);
      const fromBlock = Math.max(0, head - env.DEPOSIT_SCAN_BLOCKS);
      const start = Math.max(fromBlock, saved ?? fromBlock);
      if (start > head) { await this.writeCursor(cursorKey, head + 1); this.noteRpcSuccess(key); return 0; }
      const maxBlocks = env.DEPOSIT_SCAN_MAX_BLOCKS_PER_TICK;
      const end = Math.min(head, start + maxBlocks - 1);
      const blockNumbers = Array.from({ length: end - start + 1 }, (_, i) => start + i);
      const blocks = await mapLimit(blockNumbers, env.DEPOSIT_EVM_BLOCK_CONCURRENCY,
        (n) => rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), true] }));
      let found = 0;
      for (const blockRes of blocks) {
        for (const tx of (blockRes?.result?.transactions ?? []) as any[]) {
          const to = String(tx?.to ?? '').toLowerCase();
          if (!to || !wanted.has(to) || !tx?.hash) continue;
          await this.enqueueDetected({ txHash: String(tx.hash), network, asset, toAddress: to, receivedAmount: '0', confirmations: 0 });
          found++;
        }
      }
      await this.writeCursor(cursorKey, end + 1);
      try { noteRpcSuccessForUrl(network, rpc); } catch {}
      this.noteRpcSuccess(key);
      return found;
    } catch (e) { onRpcError(rpc, e); this.noteRpcFailure(key); return 0; }
  }

  async enqueueDetected(t: DetectedTransfer): Promise<void> {
    // Canonical hash only: rescans of the same tx in a different case coalesce
    // to one job / one credit. Malformed candidates are dropped here;
    // ChainService re-validates downstream.
    try { t = { ...t, txHash: normalizeTxHash(t.network, t.txHash) }; } catch { return; }
    const { jobService } = await import('./job.service.js');
    await jobService.enqueue('DEPOSIT_SCAN_TRANSFER', { ...t }, 'scan:' + t.network + ':' + t.txHash + ':' + (t.toAddress ?? '').toLowerCase() + ':' + (t.outputIndex ?? ''));
  }

  /** Re-drive CONFIRMING intents from the DB once their tx crosses the threshold. */
  async redriveConfirming(): Promise<number> {
    try {
      const { EscrowService } = await import('./escrow.service.js');
      const r = await new EscrowService().sweepConfirmingDeposits(100);
      return r.credited + r.failed;
    } catch { return 0; }
  }

  async scanAll(): Promise<number> {
    if (env.CHAIN_PROVIDER !== 'real' || !env.DEPOSIT_POLL_ENABLED) return 0;
    if (this.scanning) return 0; // prevent overlapping timer ticks
    this.scanning = true;
    try {
      // Single leader per shard: if another replica holds the lease, skip this
      // tick (that replica scans). The holder renews the lease on each tick.
      if (!(await this.acquireLeadership())) return 0;
      this.fullSweepActive = this.fullSweepDue();
      // Expire stale PENDING intents before scanning so expired tags/slots are
      // released even if the reconciler has not run yet.
      let n = await this.expireStaleIntents();
      const evm: Array<[Network, AssetCode]> = [[Network.SEPOLIA, AssetCode.ETH], [Network.ETHEREUM, AssetCode.ETH], [Network.BSC, AssetCode.BNB]];
      const tasks: Array<() => Promise<number>> = [
        ...evm.map(([net, asset]) => () => this.scanEvm(net, asset)),
        () => this.scanSolana(),
        () => this.scanBtc(),
        () => this.scanXrp(),
        () => this.scanXmr(),
        () => this.scanTron(),
      ];
      const results = await Promise.allSettled(tasks.map((t) => t()));
      for (const r of results) if (r.status === 'fulfilled') n += r.value;
      // Process freshly enqueued scan transfers promptly, then re-drive CONFIRMING rows.
      try { const { jobService } = await import('./job.service.js'); await jobService.drain(50, { lane: 'confirm' }); } catch {}
      try { n += await this.redriveConfirming(); } catch {}
      return n;
    } finally {
      this.fullSweepActive = false;
      this.scanning = false;
    }
  }

  /** Page size for account-based tx-history scanners, clamped per chain below. */
  private txPageSize(): number {
    return Math.max(1, Math.min(1000, env.DEPOSIT_SCAN_TX_PAGE_SIZE));
  }

  /** Hard cap on pages fetched per address and per scan tick. */
  private txMaxPages(): number {
    return Math.max(1, Math.min(100, env.DEPOSIT_SCAN_MAX_TX_PAGES));
  }

  async scanSolana(): Promise<number> {
    const { rpcProvidersRotating, advanceRpcRotation, isRpcRateLimitError, noteRpcRateLimited, noteRpcFailureForUrl, noteRpcSuccessForUrl } = await import('../config/networks.js');
    const { assertSolanaCluster } = await import('./chain.service.js');
    // Providers rotate per tick (Alchemy <-> QuickNode, separate endpoint per
    // cluster, genesis-pinned below before every scan). A 429 cools only that
    // provider down; the other settles the next tick.
    const onSolError = (net: Network, urlUsed: string, e: unknown) => {
      try { if (isRpcRateLimitError(e)) noteRpcRateLimited(net, urlUsed); else noteRpcFailureForUrl(net, urlUsed); } catch { /* bookkeeping only */ }
    };
    let found = 0;
    // Genesis-pin each Solana RPC before scanning it: SOLANA and SOLANA_DEVNET
    // share derived addresses, so scanning against the wrong cluster would
    // enqueue the other cluster's signatures under this network.
    for (const net of [Network.SOLANA, Network.SOLANA_DEVNET]) {
      const providers = rpcProvidersRotating(net);
      advanceRpcRotation(net);
      const rpc = providers[0]?.url; if (!rpc) continue;
      try { await assertSolanaCluster(rpc, net); noteRpcSuccessForUrl(net, rpc); } catch (e) { onSolError(net, rpc, e); continue; }
      found += await this.scanAddresses('solana:' + net, { network: net, asset: AssetCode.SOL, isActive: true }, async (a) => {
        const pageSize = Math.min(1000, this.txPageSize());
        const maxPages = this.txMaxPages();
        let before: string | undefined;
        let n = 0;
        for (let page = 0; page < maxPages; page++) {
          const opts: Record<string, unknown> = { limit: pageSize, ...(before ? { before } : {}) };
          const res = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: [a.address, opts] }).catch((e) => { onSolError(net, rpc, e); return null; });
          if (!res) break;
          const sigs: any[] = Array.isArray(res?.result) ? res.result : [];
          if (sigs.length === 0) break;
          for (const s of sigs) {
            if (s?.confirmationStatus !== 'confirmed' && s?.confirmationStatus !== 'finalized') continue;
            if (s?.err != null) continue;
            await this.enqueueDetected({ txHash: String(s.signature), network: a.network, asset: AssetCode.SOL, toAddress: a.address, receivedAmount: '0', confirmations: 0 });
            n++;
          }
          const last = sigs[sigs.length - 1]?.signature ? String(sigs[sigs.length - 1].signature) : '';
          if (sigs.length < pageSize || !last || last === before) break;
          before = last;
        }
        return n;
      });
    }
    return found;
  }

  async scanBtc(): Promise<number> {
    const esplora = (process.env.ESPLORA_API_URL || env.ESPLORA_API_URL || '').replace(/\/$/, ''); if (!esplora) return 0;
    return this.scanAddresses('btc', { network: Network.BITCOIN, isActive: true }, async (a) => {
      // Esplora returns server-sized pages; follow /txs/chain/:last_seen_txid
      // to reach older confirmed transactions on busy addresses.
      const maxPages = this.txMaxPages();
      const seen = new Set<string>();
      let path = '/address/' + a.address + '/txs';
      let n = 0;
      for (let page = 0; page < maxPages; page++) {
        const r = await fetch(esplora + path, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
        if (!r?.ok) break;
        const txs = (await r.json().catch(() => null)) as any[] | null;
        if (!Array.isArray(txs) || txs.length === 0) break;
        let fresh = 0;
        for (const t of txs) {
          const txid = String(t?.txid ?? '');
          if (!txid || seen.has(txid)) continue;
          seen.add(txid);
          fresh++;
          if (!t?.status?.confirmed) continue;
          // Reliable per-address net: outputs paying this address minus inputs
          // spending from it (change/outgoing). ChainService re-verifies authoritatively.
          let paidSat = 0n; let spentSat = 0n;
          for (const v of (t.vout ?? []) as any[]) if (v?.scriptpubkey_address === a.address) paidSat += BigInt(v.value ?? 0);
          for (const v of (t.vin ?? []) as any[]) if (v?.prevout?.scriptpubkey_address === a.address) spentSat += BigInt(v.prevout?.value ?? 0);
          const netSat = paidSat - spentSat;
          if (netSat <= 0n) continue;
          await this.enqueueDetected({ txHash: txid, network: Network.BITCOIN, asset: AssetCode.BTC, toAddress: a.address, receivedAmount: scaleDownLocal(netSat, 8), confirmations: Number(t.status?.confirmations ?? 0) });
          n++;
        }
        const lastConfirmed = [...txs].reverse().find((t) => t?.status?.confirmed && t?.txid)?.txid;
        const lastTxid = lastConfirmed ? String(lastConfirmed) : '';
        if (fresh === 0 || !lastTxid) break;
        path = '/address/' + a.address + '/txs/chain/' + encodeURIComponent(lastTxid);
      }
      return n;
    });
  }

  /**
   * XRP validated-transaction stream (opt-in, XRP_STREAM_ENABLED=true +
   * XRP_WS_URL set). Subscribes to validated txs for the HOT address set via
   * xrpl.js, filters to incoming native Payments with tesSUCCESS, and enqueues
   * them exactly like the poller. Reconnects with backoff; on (re)connect it
   * runs one poll tick to close the gap (missed events are covered by
   * scanXrp(), never lost). Hints only: ChainService re-verifies before credit.
   * No-op (returns a stopper) when disabled or no WS URL is configured.
   */
  async subscribeXrpStream(): Promise<() => void> {
    const noop = () => {};
    if (!env.XRP_STREAM_ENABLED) return noop;
    const wsUrl = (process.env.XRP_WS_URL || env.XRP_WS_URL || '').trim();
    if (!wsUrl) return noop;
    let stopped = false;
    let client: any;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let backoffMs = 1000;
    const schedule = () => {
      if (stopped) return;
      reconnectTimer = setTimeout(() => { void connect(); }, backoffMs);
      reconnectTimer.unref?.();
      backoffMs = Math.min(60_000, backoffMs * 2);
    };
    const connect = async () => {
      if (stopped) return;
      try {
        const { Client } = await import('xrpl');
        client = new Client(wsUrl);
        client.on('error', () => {});
        await client.connect();
        backoffMs = 1000;
        const hot = await this.findHotDepositAddresses({ network: Network.XRP, asset: AssetCode.XRP, isActive: true });
        const accounts = Array.from(new Set(hot.map((r) => r.address)));
        if (accounts.length) {
          await client.request({ command: 'subscribe', accounts, streams: ['transactions'] });
        }
        client.on('transaction', async (ev: any) => {
          try {
            const tx = ev?.tx_json ?? ev?.transaction ?? {};
            if (ev?.validated === false) return;
            const meta = ev?.meta ?? ev?.metaData;
            const result = String(meta?.TransactionResult ?? '');
            if (result && result !== 'tesSUCCESS') return;
            if (String(tx.TransactionType ?? '') !== 'Payment') return;
            const hash = String(tx.hash ?? '');
            const dest = String(tx.Destination ?? '');
            if (!hash || !dest || !accounts.includes(dest)) return; // mempool/tagged account only via re-verify anyway
            await this.enqueueDetected({ txHash: hash, network: Network.XRP, asset: AssetCode.XRP, toAddress: dest, receivedAmount: '0', confirmations: 1 });
          } catch { /* one bad event must not kill the stream */ }
        });
        // Gap-fill: poll once so anything missed while disconnected is caught.
        await this.scanXrp().catch(() => 0);
      } catch {
        schedule();
      }
    };
    void connect();
    return () => { stopped = true; if (reconnectTimer) clearTimeout(reconnectTimer); try { void client?.disconnect(); } catch {} };
  }

  async scanXrp(): Promise<number> {
    const { rpcUrlFor } = await import('../config/networks.js');
    const rpc = rpcUrlFor(Network.XRP); if (!rpc) return 0;
    return this.scanAddresses('xrp', { network: Network.XRP, isActive: true }, async (a) => {
      const pageSize = Math.min(400, this.txPageSize());
      const maxPages = this.txMaxPages();
      let marker: unknown = undefined;
      let n = 0;
      for (let page = 0; page < maxPages; page++) {
        const params: Record<string, unknown> = { account: a.address, limit: pageSize, forward: false, ...(marker !== undefined ? { marker } : {}) };
        const res = await rpcJson(rpc, { jsonrpc: '2.0', id: 1, method: 'account_tx', params: [params] }).catch(() => null);
        if (!res) break;
        const txs: any[] = Array.isArray(res?.result?.transactions) ? res.result.transactions : [];
        if (txs.length === 0) break;
        for (const t of txs) {
          const hash = String(t?.tx?.hash ?? t?.tx_json?.hash ?? ''); if (!hash) continue;
          const code = String(t?.meta?.TransactionResult ?? '');
          if (code && code !== 'tesSUCCESS') continue;
          await this.enqueueDetected({ txHash: hash, network: Network.XRP, asset: AssetCode.XRP, toAddress: a.address, receivedAmount: '0', confirmations: 1 });
          n++;
        }
        const next = res?.result?.marker;
        if (next === undefined || next === null || next === '' || next === marker) break;
        marker = next;
      }
      return n;
    });
  }

  async scanXmr(): Promise<number> {
    const url = process.env.XMR_WALLET_RPC_URL || env.XMR_WALLET_RPC_URL; if (!url) return 0;
    if (this.cooldown('xmr')) return 0;
    // Wallet RPC is the only reliable XMR source: it decrypts amount + subaddress
    // per transfer. One call regardless of user count.
    try {
      const res = await rpcJson(url, { jsonrpc: '2.0', id: 1, method: 'get_transfers', params: { in: true, out: false, pending: true, available: true, failed: false } });
      let found = 0;
      for (const t of res?.result?.in ?? []) {
        const hash = String(t.txid ?? ''); if (!hash || t.double_spend_seen) continue;
        await this.enqueueDetected({ txHash: hash, network: Network.MONERO, asset: AssetCode.XMR, toAddress: String(t.address ?? ''), receivedAmount: scaleDownLocal(BigInt(t.amount ?? 0), 12), confirmations: Number(t.confirmations ?? 0) });
        found++;
      }
      this.noteRpcSuccess('xmr');
      return found;
    } catch { this.noteRpcFailure('xmr'); return 0; }
  }

  async scanTron(): Promise<number> {
    const { rpcUrlFor } = await import('../config/networks.js');
    const rpc = (rpcUrlFor(Network.TRON) ?? '').replace(/\/$/, ''); if (!rpc) return 0;
    return this.scanAddresses('tron', { network: Network.TRON, asset: AssetCode.TRX, isActive: true }, async (a) => {
      const pageSize = Math.min(200, this.txPageSize());
      const maxPages = this.txMaxPages();
      let fingerprint: string | undefined;
      let n = 0;
      for (let page = 0; page < maxPages; page++) {
        const url = rpc + '/v1/accounts/' + encodeURIComponent(a.address) + '/transactions?limit=' + pageSize + '&only_confirmed=true&onlyTo=true' + (fingerprint ? '&fingerprint=' + encodeURIComponent(fingerprint) : '');
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
        if (!res?.ok) break;
        const body: any = await res.json().catch(() => null);
        const txs: any[] = Array.isArray(body?.data) ? body.data : [];
        if (txs.length === 0) break;
        for (const t of txs) {
          const hash = String(t?.txID ?? ''); if (!hash) continue;
          const ret = String(t?.contractRet ?? t?.ret?.[0]?.contractRet ?? ''); if (ret && ret !== 'SUCCESS') continue;
          if (t?.raw_data?.contract?.some?.((c: any) => c?.type && c.type !== 'TransferContract')) continue;
          await this.enqueueDetected({ txHash: hash, network: Network.TRON, asset: AssetCode.TRX, toAddress: a.address, receivedAmount: '0', confirmations: Number((t?.blockNumber ?? t?.raw_data?.blockNumber) ? 1 : 0) });
          n++;
        }
        const next = body?.meta?.fingerprint ? String(body.meta.fingerprint) : '';
        if (!next || next === fingerprint) break;
        fingerprint = next;
      }
      return n;
    });
  }
}
export const depositWatcher = new DepositWatcher();
