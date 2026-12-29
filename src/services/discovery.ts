import { Network, AssetCode } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { env } from '../config/env.js';
import { rpcUrlFor } from '../config/networks.js';
import { hotAddressForUser } from '../utils/signer.js';
import { parseDecimalToBigInt } from '../utils/money.js';
import { createPublicClient, http, formatUnits } from 'viem';
import { sepolia, mainnet, bsc } from 'viem/chains';

export interface DiscoverArgs { userId: string; network: Network; asset: AssetCode; amount: string; toAddress: string; after: Date }

/**
 * Errors that POSITIVELY prove no broadcast happened (validation refusal,
 * signer ceiling, invalid address, insufficient funds at sign time, signer
 * disabled/not configured). Everything else -- timeouts, connection resets,
 * generic BROADCAST_FAILED, in-flight conflicts -- is UNKNOWN: the tx may
 * have landed, so callers must not reverse/roll back on it.
 */
export function isDefiniteNoBroadcast(err: unknown): boolean {
  const e: any = err;
  const code = String(e?.code ?? '');
  const msg = String(e?.message ?? err ?? '');
  const definiteCodes = new Set(['INVALID_ADDRESS', 'AMOUNT_TOO_LARGE', 'UNSUPPORTED', 'UNSUPPORTED_ASSET', 'INSUFFICIENT_FUNDS', 'CORRELATION_PAYLOAD_MISMATCH', 'INVALID_DESTINATION']);
  if (definiteCodes.has(code)) return true;
  if (e?.status === 400 && code !== 'BROADCAST_FAILED') return true;
  return /requires SIGNER_ENABLED|WALLET_MASTER_SECRET not configured|SIGNER_URL is not configured|Invalid destination|exceeds signer per-send|Insufficient funds|did not return a real on-chain tx hash|escrow release requires/i.test(msg);
}

async function rpcJson(url: string, method: string, params: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!r.ok) throw new Error('RPC HTTP ' + r.status);
  return ((await r.json()) as any)?.result;
}

async function discoverEvm(a: DiscoverArgs): Promise<string | null> {
  const rpc = rpcUrlFor(a.network); if (!rpc) return null;
  const chain = a.network === Network.SEPOLIA ? sepolia : a.network === Network.BSC ? bsc : mainnet;
  const client = createPublicClient({ chain, transport: http(rpc) });
  const from = hotAddressForUser(a.userId, a.network, a.asset, 0).toLowerCase();
  const to = a.toAddress.toLowerCase();
  const target = parseDecimalToBigInt(a.amount);
  let latest: bigint;
  try { latest = await client.getBlockNumber(); } catch { return null; }
  const elapsedBlocks = Math.ceil((Date.now() - a.after.getTime()) / 3000) + 120;
  const depth = BigInt(Math.min(5000, Math.max(1200, elapsedBlocks)));
  const start = latest > depth ? latest - depth : 0n;
  // Bounded-parallel scan (8 in flight): newest blocks first so the common
  // case (just-broadcast tx) resolves in the first batch; a full sweep is
  // still bounded by `depth`.
  const CONCURRENCY = 8;
  let cursor = latest;
  while (cursor >= start) {
    const batch: bigint[] = [];
    for (let i = 0; i < CONCURRENCY && cursor >= start; i++, cursor--) batch.push(cursor);
    const blocks = await Promise.allSettled(batch.map((n) => client.getBlock({ blockNumber: n, includeTransactions: true })));
    for (const r of blocks) {
      if (r.status !== 'fulfilled') continue;
      const block: any = r.value;
      for (const tx of (block?.transactions ?? []) as any[]) {
        if (typeof tx === 'string') continue;
        if (String(tx.from ?? '').toLowerCase() !== from) continue;
        if (String(tx.to ?? '').toLowerCase() !== to) continue;
        if (Number(tx.timestamp ?? 0) > 0 && Number(tx.timestamp) * 1000 < a.after.getTime()) continue;
        try { if (parseDecimalToBigInt(formatUnits(tx.value, 18)) === target) return String(tx.hash); } catch { /* skip */ }
      }
    }
  }
  return null;
}

async function discoverBtc(a: DiscoverArgs): Promise<string | null> {
  const esplora = (env.ESPLORA_API_URL || '').replace(/\/$/, ''); if (!esplora) return null;
  const from = hotAddressForUser(a.userId, a.network, a.asset, 0);
  const targetSat = parseDecimalToBigInt(a.amount) / 10n ** 10n;
  const res = await fetch(esplora + '/address/' + from + '/txs'); if (!res.ok) return null;
  const txs: any[] = (await res.json()) as any[];
  for (const t of txs) {
    const ts = Number(t?.status?.block_time ?? 0) * 1000;
    if (ts > 0 && ts < a.after.getTime()) continue;
    const spentFrom = (t.vin ?? []).some((v: any) => v?.prevout?.scriptpubkey_address === from);
    if (!spentFrom) continue;
    const paid = (t.vout ?? []).filter((v: any) => v?.scriptpubkey_address === a.toAddress).reduce((acc: bigint, v: any) => acc + BigInt(v.value ?? 0), 0n);
    if (paid === targetSat && paid > 0n) return String(t.txid);
  }
  return null;
}

async function discoverSolana(a: DiscoverArgs): Promise<string | null> {
  const rpc = rpcUrlFor(a.network); if (!rpc) return null;
  const from = hotAddressForUser(a.userId, a.network, a.asset, 0);
  const targetLamports = parseDecimalToBigInt(a.amount) / 10n ** 9n;
  const sigs = (await rpcJson(rpc, 'getSignaturesForAddress', [from, { limit: 50 }])) ?? [];
  for (const s of sigs) {
    if (s?.err != null) continue;
    if (Number(s?.blockTime ?? 0) > 0 && Number(s.blockTime) * 1000 < a.after.getTime()) continue;
    const tx = await rpcJson(rpc, 'getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]).catch(() => null);
    if (!tx || tx.meta?.err != null) continue;
    const ixs = [...(tx.transaction?.message?.instructions ?? []), ...(tx.meta?.innerInstructions?.flatMap((g: any) => g.instructions ?? []) ?? [])];
    for (const ix of ixs) {
      if (ix?.program === 'system' && ix?.parsed?.type === 'transfer' && String(ix.parsed.info.destination ?? '') === a.toAddress && BigInt(ix.parsed.info.lamports ?? 0) === targetLamports) return String(s.signature);
    }
  }
  return null;
}

async function discoverXrp(a: DiscoverArgs): Promise<string | null> {
  const rpc = rpcUrlFor(a.network); if (!rpc) return null;
  const from = hotAddressForUser(a.userId, a.network, a.asset, 0);
  const targetDrops = parseDecimalToBigInt(a.amount) / 10n ** 12n;
  const txs = (await rpcJson(rpc, 'account_tx', [{ account: from, limit: 100, forward: false }]))?.transactions ?? [];
  for (const t of txs) {
    const tx = t?.tx ?? t; const meta = t?.metaData ?? t?.meta ?? {};
    if (String(meta?.TransactionResult ?? '') !== 'tesSUCCESS') continue;
    if (String(tx?.Account ?? '') !== from || String(tx?.Destination ?? '') !== a.toAddress) continue;
    const delivered = meta?.DeliveredAmount;
    const drops = typeof delivered === 'string' ? BigInt(delivered) : delivered?.value != null ? BigInt(String(delivered.value)) : null;
    if (drops !== null && drops === targetDrops && drops > 0n) return String(tx.hash);
  }
  return null;
}

async function discoverTron(a: DiscoverArgs): Promise<string | null> {
  const from = hotAddressForUser(a.userId, a.network, a.asset, 0);
  const targetSun = parseDecimalToBigInt(a.amount) / 10n ** 12n;
  let txs: any[] = [];
  try {
    const r = await fetch('https://api.trongrid.io/v1/accounts/' + from + '/transactions?only_to=true&limit=50&min_timestamp=' + a.after.getTime());
    if (r.ok) txs = (((await r.json()) as any)?.data ?? []) as any[];
  } catch { return null; }
  for (const t of txs) {
    if (String(t?.ret?.[0]?.contractRet ?? '') !== 'SUCCESS') continue;
    const c = t?.raw_data?.contract?.[0];
    if (!c || c.type !== 'TransferContract') continue;
    const val = c.parameter?.value ?? {};
    const toHex = String(val.to_address ?? '').toLowerCase();
    if (toHex && a.toAddress.startsWith('41') && toHex !== a.toAddress.toLowerCase()) continue;
    if (BigInt(val.amount ?? 0) === targetSun && targetSun > 0n) return String(t.txID);
  }
  return null;
}

async function discoverXmr(a: DiscoverArgs): Promise<string | null> {
  const url = env.XMR_WALLET_RPC_URL; if (!url) return null;
  const row = await prisma.depositAddress.findFirst({ where: { userId: a.userId, network: a.network, asset: a.asset, isActive: true } });
  if (!row) return null;
  const targetAtomic = parseDecimalToBigInt(a.amount) / 10n ** 6n;
  const outs = (await rpcJson(url, 'get_transfers', { out: true, pending: true, available: true, failed: false }))?.out ?? [];
  for (const t of outs) {
    if (String(t?.address ?? '') !== a.toAddress) continue;
    const ts = Number(t?.timestamp ?? 0) * 1000;
    if (ts > 0 && ts < a.after.getTime()) continue;
    if (BigInt(t?.amount ?? 0) === targetAtomic && targetAtomic > 0n) return String(t.txid);
  }
  return null;
}

/**
 * On-chain discovery of an outgoing transfer after a send error/timeout.
 * Every supported chain is covered. Returns the txHash only on an exact
 * from+to+amount match at/after `after`; null means "not found / cannot
 * prove" -- NOT "proven absent". Callers must treat null as unknown
 * (fail closed) unless the original error was a definite no-broadcast.
 */
export async function discoverOutgoingTx(a: DiscoverArgs): Promise<string | null> {
  try {
    if (a.network === Network.SEPOLIA || a.network === Network.ETHEREUM || a.network === Network.BSC) return await discoverEvm(a);
    if (a.network === Network.BITCOIN) return await discoverBtc(a);
    if (a.network === Network.SOLANA || a.network === Network.SOLANA_DEVNET) return await discoverSolana(a);
    if (a.network === Network.XRP) return await discoverXrp(a);
    if (a.network === Network.TRON) return await discoverTron(a);
    if (a.network === Network.MONERO) return await discoverXmr(a);
  } catch { return null; }
  return null;
}
