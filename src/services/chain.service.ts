
import { createPublicClient, http, getAddress, type Address, TransactionNotFoundError, TransactionReceiptNotFoundError } from 'viem';

/** RPC outage/transport failure during verification. Callers (reorg sweep, claim paths) must fail closed/retry on this, NEVER treat it as tx-missing. Genuine missing/reverted txs use plain Error messages containing 'not found'/'reverted' without this marker. */
export class RpcOutageError extends Error { readonly code = 'RPC_ERROR'; constructor(msg: string) { super('RPC_ERROR: ' + msg); this.name = 'RpcOutageError'; } }
function isNotFoundErr(e: any): boolean { return e instanceof TransactionNotFoundError || e instanceof TransactionReceiptNotFoundError || String(e?.name ?? '') === 'TransactionNotFoundError' || String(e?.name ?? '') === 'TransactionReceiptNotFoundError'; }
/** Canonical EIP-55 form of a raw RPC EVM address (RPCs return lowercase hex; DB rows are checksummed). EVM case carries no meaning, so lowercasing first never changes the address. */
function canonicalEvmAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) return undefined;
  return getAddress(value.toLowerCase() as Address);
}
import { sepolia, mainnet, bsc } from 'viem/chains';
import { Network, AssetCode } from '@prisma/client';
import { normalizeTronAddress } from '../utils/encoding.js';
export { base58Encode as tronBase58Encode, normalizeTronAddress } from '../utils/encoding.js';
import { rpcUrlFor, rpcProvidersRotating, advanceRpcRotation, noteRpcSuccessForUrl, noteRpcRateLimited, noteRpcFailureForUrl, isRpcRateLimitError, SOLANA_GENESIS_HASHES, solanaRpcUrlsCollide } from '../config/networks.js';

/** One Tron full-node HTTP call (REST path, NOT JSON-RPC). */
async function tronPost(rpc: string, path: string, body: unknown): Promise<any> {
  const r = await fetch(rpc.replace(/\/+$/, '') + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...tronHeaders() }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new RpcOutageError('TRON RPC HTTP ' + r.status + ' on ' + path);
  return r.json();
}
/** TronGrid API key (optional; raises rate limits). Sent as TRON-PRO-API-KEY. */
function tronHeaders(): Record<string, string> {
  const k = (process.env.TRON_API_KEY || '').trim();
  return k ? { 'TRON-PRO-API-KEY': k } : {};
}
async function tronGetTx(rpc: string, txHash: string): Promise<any> {
  const r = await tronPost(rpc, '/wallet/gettransactionbyid', { value: txHash });
  return r?.result ?? r;
}
async function tronGetTxInfo(rpc: string, txHash: string): Promise<any> {
  const r = await tronPost(rpc, '/wallet/gettransactioninfobyid', { value: txHash });
  return r?.result ?? r;
}
async function tronGetNowBlock(rpc: string): Promise<any> {
  const r = await tronPost(rpc, '/wallet/getnowblock', {});
  return r?.result ?? r;
}
import { env } from '../config/env.js';
import { normalizeTxHash, canonicalTxHashFromChain } from '../utils/txHash.js';

/**
 * SERVER-SIDE chain verification. Browser/wagmi/RPC claims are NEVER trusted:
 * clients may submit only a txHash; amount/to/confirms are re-read here via RPC.
 * wagmi/viem in the browser is only for UX (wallet connect / sending to the
 * deposit address) — crediting happens exclusively after this service verifies.
 */
export interface TxOutput { toAddress: string; amount: string; /** Original chain output position (vout index for BTC, transfer position for account chains) before address filtering. */ index?: number; }
export interface TxInput { fromAddress: string; amount: string; }
export interface VerifiedTx { /** Canonical txHash from the chain response (normalised per utils/txHash.ts) — the ONLY form ledger keys / intent.txHash may use. */ txHash: string; receivedAmount: string; confirmations: number; toAddress: string; asset: AssetCode; fromAddress?: string; reorged?: boolean; outputs?: TxOutput[]; inputs?: TxInput[]; /** On-chain timestamp (block/ledger time) of the verified tx. Used to reject old transactions being replayed/claimed by newer deposit intents. Undefined when the chain response carries no time (never guessed). */ txTimestamp?: Date; }
/** Parse a chain timestamp (seconds, milliseconds or ripple epoch) into a Date; undefined when missing/invalid. */
function parseChainTime(v: unknown, rippleEpoch = false): Date | undefined {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unix = rippleEpoch ? n + 946684800 : n;
  const ms = unix > 1e11 ? unix : unix * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
/** Sum of outputs paying `toAddress` (exact address match, case-insensitive). 0n if none / no outputs parsed. */
/**
 * Inputs spending FROM `address` in a verified tx (BTC change spends).
 * A tx that pays an address AND spends from it (our own withdrawal:
 * payment out + change back to the same deposit address) has a NET
 * effect on that address of paid - spent; see netToAddress.
 */
export function spentFromAddress(verified: VerifiedTx, fromAddress: string): bigint {
  const target = fromAddress.toLowerCase();
  let total = 0n;
  for (const i of verified.inputs ?? []) {
    if (i.fromAddress.toLowerCase() === target) { try { total += parseDecimalBigIntLocal(i.amount); } catch { /* skip malformed */ } }
  }
  return total;
}
/** Net inflow to `address`: outputs paying it minus inputs spending from it.
 * Credit ONLY this figure — gross outputs would re-credit withdrawal
 * change that was already the user's balance before the withdrawal. */
export function netToAddress(verified: VerifiedTx, address: string): bigint {
  return paidToAddress(verified, address) - spentFromAddress(verified, address);
}
export function paidToAddress(verified: VerifiedTx, toAddress: string): bigint {
  const target = toAddress.toLowerCase();
  if (verified.outputs?.length) {
    let total = 0n;
    for (const o of verified.outputs) {
      if (o.toAddress.toLowerCase() === target) {
        try { total += parseDecimalBigIntLocal(o.amount); } catch { /* skip malformed */ }
      }
    }
    return total;
  }
  return verified.toAddress.toLowerCase() === target ? parseDecimalBigIntLocal(verified.receivedAmount) : 0n;
}
function parseDecimalBigIntLocal(amount: string): bigint {
  const neg = amount.startsWith('-');
  const [w, f = ''] = amount.replace(/^-/, '').split('.');
  const frac = (f + '0'.repeat(18)).slice(0, 18);
  const v = BigInt(w || '0') * 10n ** 18n + BigInt(frac || '0');
  return neg ? -v : v;
}
/**
 * Pure BTC output parsing (Esplora shape), unit-testable without RPC.
 * receivedAmount = sum of ALL vout values when no expected address is given
 * (legacy callers); when expectedToAddress is given it is the sum paying that
 * exact address — the reliable figure for multi-output txs (payment + change).
 */
export function btcInputsFromEsploraTx(tx: any): TxInput[] {
  return (tx.vin ?? [])
    .filter((v: any) => v?.prevout?.scriptpubkey_address)
    .map((v: any) => ({ fromAddress: String(v.prevout.scriptpubkey_address), amount: scaleDown(BigInt(v.prevout.value ?? 0), 8) }));
}
export function btcOutputsFromEsploraTx(tx: any, expectedToAddress?: string): { receivedAmount: string; toAddress: string; outputs: TxOutput[]; inputs: TxInput[] } {
  const outputs: TxOutput[] = (tx.vout ?? [])
    .map((v: any, i: number) => ({ v, i }))
    .filter(({ v }: { v: any; i: number }) => v?.scriptpubkey_address)
    .map(({ v, i }: { v: any; i: number }) => ({ toAddress: String(v.scriptpubkey_address), amount: scaleDown(BigInt(v.value ?? 0), 8), index: i }));
  const inputs = btcInputsFromEsploraTx(tx);
  if (expectedToAddress) {
    const target = expectedToAddress.toLowerCase();
    let paid = 0n; let spent = 0n;
    for (const o of outputs) if (o.toAddress.toLowerCase() === target) paid += parseDecimalBigIntLocal(o.amount);
    for (const i of inputs) if (i.fromAddress.toLowerCase() === target) spent += parseDecimalBigIntLocal(i.amount);
    // Net per address (same rule as the watcher scanBtc): a withdrawal tx
    // paying 0.3 out and 0.7 change back to the same address nets -0.3,
    // never +0.7. Without expectedToAddress inputs are still returned so
    // callers can net once they know the credited address.
    const net = paid - spent;
    const first = outputs.find((o) => o.toAddress.toLowerCase() === target);
    return { receivedAmount: scaleDown(net, 18), toAddress: first?.toAddress ?? '', outputs, inputs };
  }
  const first = outputs[0];
  const total = outputs.reduce((acc: bigint, o: TxOutput) => acc + parseDecimalBigIntLocal(o.amount), 0n);
  return { receivedAmount: total !== 0n ? scaleDown(total, 18) : '0', toAddress: first?.toAddress ?? '', outputs, inputs };
}
/**
 * Pure Solana (jsonParsed getTransaction) transfer parsing, unit-testable
 * without RPC. Collects EVERY system transfer (top-level + CPI inner) as
 * per-destination outputs and per-source inputs, in instruction order.
 * Amounts are SOL decimal strings (lamports / 1e9). Zero-lamport and
 * malformed entries are skipped so they can never inflate a credit.
 */
export function solanaTransfersFromParsedTx(tx: any): { outputs: TxOutput[]; inputs: TxInput[] } {
  const outputs: TxOutput[] = []; const inputs: TxInput[] = [];
  const visit = (ixs: any[]) => {
    for (const ix of ixs ?? []) {
      if (ix?.program !== 'system' || ix?.parsed?.type !== 'transfer') continue;
      const info = ix.parsed.info ?? {};
      const destination = info.destination ? String(info.destination) : '';
      const source = info.source ? String(info.source) : '';
      let lamports = 0n;
      try { lamports = BigInt(info.lamports ?? 0); } catch { continue; }
      if (lamports <= 0n || !destination) continue;
      const amount = scaleDown(lamports, 9);
      outputs.push({ toAddress: destination, amount, index: outputs.length });
      if (source) inputs.push({ fromAddress: source, amount });
    }
  };
  visit(tx?.transaction?.message?.instructions ?? []);
  for (const g of tx?.meta?.innerInstructions ?? []) visit(g?.instructions ?? []);
  return { outputs, inputs };
}
/**
 * Pure Tron (gettransactionbyid) transfer parsing, unit-testable without RPC.
 * Collects EVERY TransferContract in raw_data.contract[] as a per-destination
 * output + per-source input (sun -> TRX decimal). A non-TransferContract
 * entry means the tx also moved assets through a contract (TRC-20/trigger):
 * fail closed rather than guessing native amounts from a mixed tx.
 * Zero-amount entries are skipped so they can never inflate a credit.
 */
export function tronTransfersFromTx(tx: any): { outputs: TxOutput[]; inputs: TxInput[] } {
  const outputs: TxOutput[] = []; const inputs: TxInput[] = [];
  for (const entry of tx?.raw_data?.contract ?? []) {
    const type = String(entry?.type ?? '');
    if (type && type !== 'TransferContract') {
      throw new Error('UNSUPPORTED: TRON verification supports native TRX only; got contract type ' + type);
    }
    const value = entry?.parameter?.value ?? {};
    let sun = 0n;
    try { sun = BigInt(value.amount ?? 0); } catch { continue; }
    if (sun <= 0n) continue;
    const toAddress = normalizeTronAddress(String(value.to_address ?? ''));
    if (!toAddress) continue;
    const amount = scaleDown(sun, 6);
    outputs.push({ toAddress, amount, index: outputs.length });
    const fromAddress = normalizeTronAddress(String(value.owner_address ?? ''));
    if (fromAddress) inputs.push({ fromAddress, amount });
  }
  return { outputs, inputs };
}
function scaleDown(raw: bigint, decimals: number): string {
  const neg = raw < 0n; const a = neg ? -raw : raw; const base = 10n ** BigInt(decimals);
  const w = a / base; const f = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  // pad fractional to 18-scale decimal string accepted by money utils (it parses any precision <=18)
  return (neg ? '-' : '') + w.toString() + (f ? '.' + f : '');
}
async function fetchJson(url: string, body: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new RpcOutageError('RPC HTTP ' + r.status);
  return await r.json().catch(() => ({}) as any);
}
export function noteRpcOutcomeForUrl(network?: Network, url?: string, ok?: boolean, rateLimited?: boolean) {
  if (!network || !url) return;
  try {
    if (ok) noteRpcSuccessForUrl(network, url);
    else if (rateLimited) noteRpcRateLimited(network, url);
    else noteRpcFailureForUrl(network, url);
  } catch { /* rotation bookkeeping must never break verification */ }
}
export { isRpcRateLimitError };
const solanaGenesisCache = new Map<string, string>();
// In-flight genesis lookups, keyed by RPC URL: two concurrent verifies must
// not race two getGenesisHash calls for one URL (the second write would
// silently win and could pin a swapped endpoint to the wrong network).
const solanaGenesisInflight = new Map<string, Promise<string>>();
/**
 * Pin the Solana RPC to the claimed network by genesis hash. SOLANA and
 * SOLANA_DEVNET share addresses/signatures, so without this a devnet RPC
 * verifies devnet txs as mainnet SOLANA (free devnet SOL -> real balance).
 * Fail closed on unknown/unreachable genesis. Cached per RPC URL (env is
 * static per process).
 */
export async function assertSolanaCluster(rpc: string, network: Network): Promise<void> {
  const expected = SOLANA_GENESIS_HASHES[network];
  if (!expected) throw new Error('Unsupported Solana network for verification: ' + network);
  let actual = solanaGenesisCache.get(rpc);
  if (!actual) {
    let inflight = solanaGenesisInflight.get(rpc);
    if (!inflight) {
      inflight = (async () => {
        const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }).catch(() => null);
        return String(res?.result ?? '');
      })();
      solanaGenesisInflight.set(rpc, inflight);
    }
    try { actual = await inflight; } finally { solanaGenesisInflight.delete(rpc); }
    if (!actual) throw new Error('Could not determine Solana RPC genesis hash for ' + network + '; refusing to verify');
    solanaGenesisCache.set(rpc, actual);
  }
  if (actual !== expected) throw new Error('Solana RPC cluster mismatch for ' + network + ': genesis hash ' + actual + ' != expected ' + expected + ' (RPC points at a different cluster); refusing to verify');
}
export class ChainService {
  async verifyTx(network: Network, txHash: string, expectedAsset?: AssetCode, expectedToAddress?: string): Promise<VerifiedTx> {
    // Validate + canonicalise BEFORE the hash touches any RPC param or URL
    // (e.g. BTC Esplora `/tx/<txid>#1` must never resolve-and-split keys).
    const canonicalTxHash = normalizeTxHash(network, txHash);
    txHash = canonicalTxHash;
    if (network === Network.SEPOLIA || network === Network.ETHEREUM || network === Network.BSC) return this.verifyEvm(network, txHash, expectedAsset, expectedToAddress);
    if (network === Network.SOLANA || network === Network.SOLANA_DEVNET) return this.verifySolana(network, txHash, expectedToAddress);
    if (network === Network.BITCOIN) return this.verifyBtc(txHash, expectedToAddress);
    if (network === Network.XRP) return this.verifyXrp(txHash, expectedToAddress);
    if (network === Network.MONERO) return this.verifyXmr(txHash, expectedToAddress);
    if (network === Network.TRON) return this.verifyTron(txHash, expectedToAddress);
    throw new Error('Unsupported network for verification: ' + network);
  }
  private async verifyEvm(network: Network, txHash: string, expectedAsset?: AssetCode, expectedToAddress?: string): Promise<VerifiedTx> {
    const nativeAsset = network === Network.BSC ? AssetCode.BNB : AssetCode.ETH;
    if (expectedAsset && expectedAsset !== nativeAsset) throw new Error('Only native EVM asset ' + nativeAsset + ' is supported on ' + network);
    const chain = network === Network.SEPOLIA ? sepolia : network === Network.BSC ? bsc : mainnet;
    // Dual-provider failover: try Alchemy / QuickNode (rotated start) in turn.
    // A 429 or outage on one provider cools it down and the OTHER provider
    // answers this same verification — never a hard failure just because the
    // first pick was rate-limited. Genuine not-found/reverted errors are
    // authoritative from whichever provider answered and are NOT retried.
    const providers = rpcProvidersRotating(network);
    advanceRpcRotation(network);
    if (!providers.length) throw new Error('RPC URL not configured for ' + network);
    let lastErr: any;
    for (const p of providers) {
      try {
        const v = await this.verifyEvmVia(p.url, network, chain, txHash, nativeAsset, expectedToAddress);
        noteRpcSuccessForUrl(network, p.url);
        return v;
      } catch (e: any) {
        if (isRpcRateLimitError(e) || e?.code === 'RPC_ERROR') {
          if (isRpcRateLimitError(e)) noteRpcRateLimited(network, p.url); else noteRpcFailureForUrl(network, p.url);
          lastErr = e; continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof RpcOutageError ? lastErr : new RpcOutageError('All EVM RPC providers failed for ' + network + ': ' + String(lastErr?.message ?? lastErr).slice(0, 200));
  }
  private async verifyEvmVia(rpc: string, network: Network, chain: any, txHash: string, nativeAsset: AssetCode, expectedToAddress?: string): Promise<VerifiedTx> {
    const client = createPublicClient({ chain, transport: http(rpc) });
    const actualChainId = await client.getChainId();
    if (actualChainId !== chain.id) throw new Error('Configured RPC chain ID mismatch for ' + network + ': expected ' + chain.id + ', received ' + actualChainId);
    let tx: any; let receipt: any;
    try { tx = await client.getTransaction({ hash: txHash as Address }); } catch (e: any) { if (isNotFoundErr(e)) throw new Error('EVM tx not found'); throw new RpcOutageError('getTransaction failed: ' + String(e?.message ?? e).slice(0, 200)); }
    try { receipt = await client.getTransactionReceipt({ hash: txHash as Address }); } catch (e: any) { if (isNotFoundErr(e)) throw new Error('EVM tx not found (no receipt)'); throw new RpcOutageError('getTransactionReceipt failed: ' + String(e?.message ?? e).slice(0, 200)); }
    if (receipt.status !== 'success') throw new Error('EVM tx reverted');
    if (!tx) throw new Error('EVM tx not found');
    let latest: bigint; try { latest = await client.getBlockNumber(); } catch (e: any) { throw new RpcOutageError('getBlockNumber failed: ' + String(e?.message ?? e).slice(0, 200)); }
    const confirms = Number(latest - receipt.blockNumber + 1n);
    // Block timestamp is the on-chain time of this tx (bounds old-payment replay).
    let txTimestamp: Date | undefined;
    try { const blk: any = await client.getBlock({ blockNumber: receipt.blockNumber }); txTimestamp = parseChainTime(blk?.timestamp); } catch { txTimestamp = undefined; }
    if (!tx.to || tx.value <= 0n) throw new Error('EVM transaction must be a successful native-coin transfer to an address');
    // Return canonical checksummed addresses: downstream owner/address lookups
    // compare against checksummed DepositAddress rows, while raw RPC hex is
    // lowercase and would never match.
    const toAddress = canonicalEvmAddress(tx.to);
    if (!toAddress) throw new Error('EVM transaction has no valid recipient address');
    const fromAddress = canonicalEvmAddress(tx.from);
    const amount = scaleDown(tx.value, 18);
    const outputs: TxOutput[] = [{ toAddress, amount, index: 0 }];
    const inputs: TxInput[] = fromAddress ? [{ fromAddress, amount }] : [];
    if (expectedToAddress && (toAddress.toLowerCase() !== expectedToAddress.toLowerCase() || netToAddress({ txHash, receivedAmount: amount, confirmations: confirms, toAddress, asset: nativeAsset, outputs, inputs }, expectedToAddress) <= 0n)) {
      throw new Error('EVM tx has no transfer paying expected deposit address ' + expectedToAddress + ' (not found)');
    }
    return { txHash: canonicalTxHashFromChain(network, tx.hash, txHash), receivedAmount: amount, confirmations: confirms, toAddress, asset: nativeAsset, outputs, inputs, txTimestamp, fromAddress };
  }
  private async verifySolana(network: Network, txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    // Dual-provider failover across Alchemy / QuickNode (rotated start).
    // Genesis pinning (assertSolanaCluster) runs per provider inside
    // verifySolanaVia, so a wrong-cluster endpoint can never verify here;
    // a 429/outage cools that provider down and the other answers instead.
    // solanaRpcUrlsCollide() guards the shared-URL double credit.
    const providers = rpcProvidersRotating(network);
    advanceRpcRotation(network);
    if (!providers.length) throw new Error('Solana RPC not configured for ' + network);
    let lastErr: any;
    for (const p of providers) {
      try {
        const v = await this.verifySolanaVia(p.url, network, txHash, expectedToAddress);
        noteRpcSuccessForUrl(network, p.url);
        return v;
      } catch (e: any) {
        if (isRpcRateLimitError(e) || e?.code === 'RPC_ERROR') {
          if (isRpcRateLimitError(e)) noteRpcRateLimited(network, p.url); else noteRpcFailureForUrl(network, p.url);
          lastErr = e; continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof RpcOutageError ? lastErr : new RpcOutageError('All Solana RPC providers failed for ' + network + ': ' + String(lastErr?.message ?? lastErr).slice(0, 200));
  }
  private async verifySolanaVia(rpc: string, network: Network, txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    // Hard stop on the shared-RPC double credit: with both networks on one
    // URL every downstream check (addresses, signatures) is identical for
    // SOLANA and SOLANA_DEVNET, so a devnet tx would verify as mainnet.
    if (solanaRpcUrlsCollide()) throw new Error('SOLANA_RPC_URL and SOLANA_DEVNET_RPC_URL must differ; refusing to verify Solana tx (shared RPC lets one signature credit on both SOLANA and SOLANA_DEVNET)');
    if (network === Network.SOLANA_DEVNET && !env.SOLANA_DEVNET_ENABLED) throw new Error('SOLANA_DEVNET verification disabled (SOLANA_DEVNET_ENABLED=false); refusing to verify');
    await assertSolanaCluster(rpc, network);
    const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }] });
    const tx = res?.result; if (!tx) throw new Error('Solana tx not found');
    const canonicalTxHash = canonicalTxHashFromChain(network, tx.transaction?.signatures?.[0], txHash);
    const txTimestamp = parseChainTime(tx.blockTime);
    // A failed tx (insufficient lamports, program error, ...) still carries
    // its instructions in the message, so presence of a transfer ix proves
    // nothing. meta.err != null means no balance changes landed: refuse.
    if (tx.meta?.err != null) throw new Error('Solana tx failed on-chain (meta.err=' + JSON.stringify(tx.meta.err) + '); refusing to credit');
    const slotRes = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getSlot' });
    const slot = Number(slotRes?.result ?? tx.slot ?? 0);
    const confirms = Math.max(0, slot - Number(tx.slot ?? slot) + 1);
    // Per-destination outputs/inputs (top-level AND CPI inner instructions).
    // NEVER sum across destinations: a tx paying the pool hot wallet a dust
    // amount first and the rest elsewhere must credit ONLY what landed on
    // the credited address. Populating outputs/inputs lets creditTopUp /
    // processVerifiedDeposit run netToAddress against the expected address
    // (paid out minus spent out of it), exactly like the BTC verifier.
    const { outputs, inputs } = solanaTransfersFromParsedTx(tx);
    if (!outputs.length) throw new Error('No SOL transfer in tx (SPL token verification requires mint config)');
    if (expectedToAddress) {
      const expected = expectedToAddress.toLowerCase();
      const paid = outputs.filter((o) => o.toAddress.toLowerCase() === expected).reduce((acc, o) => acc + parseDecimalBigIntLocal(o.amount), 0n);
      const spent = inputs.filter((i) => i.fromAddress.toLowerCase() === expected).reduce((acc, i) => acc + parseDecimalBigIntLocal(i.amount), 0n);
      if (paid - spent <= 0n) throw new Error('Solana tx has no transfer paying expected deposit address ' + expectedToAddress + ' (not found)');
      const first = outputs.find((o) => o.toAddress.toLowerCase() === expected);
      // paid/spent are 18-decimal-scaled (parseDecimalBigIntLocal), so scale back at 18.
      return { txHash: canonicalTxHash, receivedAmount: scaleDown(paid - spent, 18), confirmations: confirms, toAddress: first?.toAddress ?? expectedToAddress, asset: AssetCode.SOL, outputs, inputs, txTimestamp, fromAddress: inputs[0]?.fromAddress };
    }
    // No expected address (legacy claim path): toAddress stays the FIRST
    // destination for owner lookup, but receivedAmount is NO LONGER the
    // cross-destination sum — it is exactly what paid that first address.
    // Credit paths re-derive the net figure per expected address from
    // outputs/inputs anyway; this keeps every other consumer honest too.
    const to = outputs[0]!.toAddress;
    const paidFirst = outputs.filter((o) => o.toAddress.toLowerCase() === to.toLowerCase()).reduce((acc, o) => acc + parseDecimalBigIntLocal(o.amount), 0n);
    const spentFirst = inputs.filter((i) => i.fromAddress.toLowerCase() === to.toLowerCase()).reduce((acc, i) => acc + parseDecimalBigIntLocal(i.amount), 0n);
    return { txHash: canonicalTxHash, receivedAmount: scaleDown(paidFirst - spentFirst, 18), confirmations: confirms, toAddress: to, asset: AssetCode.SOL, outputs, inputs, txTimestamp, fromAddress: inputs[0]?.fromAddress };
  }
  private async verifyBtc(txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    const rpc = (process.env.BTC_RPC_URL || rpcUrlFor(Network.BITCOIN) || '').replace(/\/$/, '') || undefined;
    // Esplora (mempool.space-compatible) is the primary path. ESPLORA_API_URL is the
    // API base (e.g. https://mempool.space/testnet4/api). Outputs are parsed per-address
    // so multi-output txs (payment + change) credit exactly what pays our address.
    const esploraBase = ((process.env.ESPLORA_API_URL || rpc || '').replace(/\/$/, '').replace(/\/tx$/, ''));
    if (esploraBase && (process.env.ESPLORA_API_URL || env.ESPLORA_API_URL || rpc?.includes('/tx'))) {
      let r: Response; try { r = await fetch(esploraBase + '/tx/' + txHash, { signal: AbortSignal.timeout(20_000) }); } catch (e:any) { throw new RpcOutageError('Esplora fetch failed: ' + String(e?.message ?? e).slice(0, 200)); }
      if (!r.ok) { if (r.status === 404) throw new Error('BTC tx not found'); throw new RpcOutageError('Esplora HTTP ' + r.status + ' (not a 404: outage/rate-limit, never proof of absence)'); }
      const tx: any = await r.json();
      // A failed tip lookup must NOT default to 0 confirmations: handleReorg
      // reads confirmations < required as a vanished deposit and would reverse
      // a real payment on a mere Esplora rate-limit/outage. Fail closed.
      let tipR: Response; try { tipR = await fetch(esploraBase + '/blocks/tip/height', { signal: AbortSignal.timeout(20_000) }); } catch (e:any) { throw new RpcOutageError('Esplora tip fetch failed: ' + String(e?.message ?? e).slice(0, 200)); }
      if (!tipR.ok) throw new RpcOutageError('Esplora tip HTTP ' + tipR.status + ' (rate-limit/outage, never proof of absence)');
      const tip = Number((await tipR.text()).trim());
      if (!Number.isFinite(tip)) throw new RpcOutageError('Esplora tip height unparseable');
      const confirms = tx.status?.confirmed && tip ? tip - Number(tx.status.block_height) + 1 : 0;
      const parsed = btcOutputsFromEsploraTx(tx, expectedToAddress);
      if (expectedToAddress && parseDecimalBigIntLocal(parsed.receivedAmount) <= 0n) throw new Error('BTC tx has no output paying expected deposit address ' + expectedToAddress + ' (not found)');
      const txTimestamp = parseChainTime(tx.status?.block_time);
      return { txHash: canonicalTxHashFromChain(Network.BITCOIN, tx.txid, txHash), receivedAmount: parsed.receivedAmount, confirmations: confirms, toAddress: parsed.toAddress, asset: AssetCode.BTC, outputs: parsed.outputs, inputs: parsed.inputs, txTimestamp };
    }
    if (rpc) {
      const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getrawtransaction', params: [txHash, true] });
      const tx = res?.result; if (!tx) throw new Error('BTC tx not found via Core RPC');
      const chain = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getblockchaininfo', params: [] });
      const tip = Number(chain?.result?.blocks ?? 0); const height = Number(tx.blockheight ?? 0);
      let txTimestamp: Date | undefined = parseChainTime(tx.time ?? tx.blocktime);
      if (!txTimestamp && tx.blockhash) { try { const blk: any = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getblock', params: [tx.blockhash, 1] }); txTimestamp = parseChainTime(blk?.result?.time); } catch { txTimestamp = undefined; } }
      // Core RPC amounts are BTC decimals; parse every output, then credit only the
      // sum paying the expected deposit address when one is supplied.
      const outputs: TxOutput[] = (tx.vout ?? []).map((v: any, i: number) => ({ v, i })).filter(({ v }: any) => v?.scriptPubKey?.address).map(({ v, i }: any) => ({ toAddress: String(v.scriptPubKey.address), amount: String(v.value ?? 0), index: i }));
      // Core RPC: vin[].prevout may be absent without txindex; fetch prevouts
      // when available so change-spends net out exactly like the Esplora path.
      const inputs: TxInput[] = (tx.vin ?? []).filter((v: any) => v?.prevout?.scriptPubKey?.address).map((v: any) => ({ fromAddress: String(v.prevout.scriptPubKey.address), amount: String(v.prevout.value ?? 0) }));
      const all = outputs.reduce((acc: bigint, o: TxOutput) => acc + parseDecimalBigIntLocal(o.amount), 0n);
      const received = expectedToAddress ? scaleDown(netToAddress({ txHash, receivedAmount: '0', confirmations: 0, toAddress: '', asset: AssetCode.BTC, outputs, inputs }, expectedToAddress), 18) : scaleDown(all, 18);
      if (expectedToAddress && parseDecimalBigIntLocal(received) <= 0n) throw new Error('BTC tx has no output paying expected deposit address ' + expectedToAddress + ' (not found)');
      const first = expectedToAddress ? outputs.find((o) => o.toAddress.toLowerCase() === expectedToAddress.toLowerCase()) : outputs[0];
      return { txHash: canonicalTxHashFromChain(Network.BITCOIN, tx.txid, txHash), receivedAmount: received, confirmations: height > 0 ? tip - height + 1 : 0, toAddress: first?.toAddress ?? '', asset: AssetCode.BTC, outputs, inputs, txTimestamp };
    }
    throw new Error('BTC RPC not configured');
  }
  private async verifyXrp(txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    const rpc = rpcUrlFor(Network.XRP) ?? 'https://s.altnet.rippletest.net:51234';
    const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'tx', params: [{ transaction: txHash, binary: false }] });
    const tx = res?.result; if (!tx || tx.validated === false) throw new Error('XRP tx not found/unvalidated');
    // The JSON-RPC `tx` method puts the tx outcome in `result.meta`;
    // `metaData` is only the legacy name (older rippled/WebSocket shapes).
    // Reading only metaData made every normal XRP deposit look like
    // result=unknown and get refused. Read meta first, metaData as fallback.
    const meta = tx.meta ?? tx.metaData ?? {};
    // A validated-ledger tx can still be a FAILED payment (tec*/ter*...):
    // it landed, but no coins moved. Only tesSUCCESS credits — everything
    // else is refused, exactly like EVM receipt.status.
    const resultCode = String(meta.TransactionResult ?? tx.TransactionResult ?? '');
    if (resultCode !== 'tesSUCCESS') throw new Error('XRP tx did not succeed (result=' + (resultCode || 'unknown') + '); refusing to credit');
    const ledger = Number(tx.ledger_index ?? 0);
    let confirms = 0;
    // Fail closed: a failed validated-ledger lookup must never fabricate
    // confirmations=1 (which the reorg sweep reads as a vanished deposit).
    try { const l = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'ledger', params: [{ ledger_index: 'validated', transactions: false }] }); confirms = Math.max(0, Number(l?.result?.ledger_index ?? ledger) - ledger + 1); } catch (e:any) { throw (e as any)?.code === 'RPC_ERROR' ? e : new RpcOutageError('XRP validated ledger lookup failed: ' + String(e?.message ?? e).slice(0, 200)); }
    // Credit ONLY what was actually delivered. Native XRP amounts are plain
    // STRINGS of drops (IOU amounts are objects with .value): the old code
    // read .value off the string (undefined), fell through to the full
    // intended Amount, and credited tfPartialPayment shortfalls in full.
    // `meta` (JSON-RPC tx) first; `delivered_amount` is the API v2 spelling.
    const delivered = meta.DeliveredAmount ?? meta.delivered_amount ?? tx.DeliveredAmount;
    if (delivered == null) throw new Error('XRP tx has no DeliveredAmount in metadata; refusing to credit intended Amount');
    const deliveredObj = typeof delivered === 'object' ? delivered : null;
    if (deliveredObj && (deliveredObj.currency !== undefined || deliveredObj.issuer !== undefined)) {
      // IOU delivery, not native XRP drops: fail closed (native asset only).
      throw new Error('UNSUPPORTED: XRP verification is native XRP only; got IOU DeliveredAmount ' + JSON.stringify(deliveredObj).slice(0, 120));
    }
    const drops = BigInt(typeof delivered === 'object' ? String(delivered.value ?? '0') : String(delivered));
    if (drops <= 0n) throw new Error('XRP tx delivered zero drops; refusing to credit');
    const toAddress = String(tx.Destination ?? '');
    const amount = scaleDown(drops, 6);
    const outputs: TxOutput[] = [{ toAddress, amount, index: 0 }];
    const fromAddress = String(tx.Account ?? '');
    const inputs: TxInput[] = fromAddress ? [{ fromAddress, amount }] : [];
    if (expectedToAddress && (toAddress.toLowerCase() !== expectedToAddress.toLowerCase() || netToAddress({ txHash, receivedAmount: amount, confirmations: confirms, toAddress, asset: AssetCode.XRP, outputs, inputs }, expectedToAddress) <= 0n)) {
      throw new Error('XRP tx has no transfer paying expected deposit address ' + expectedToAddress + ' (not found)');
    }
    const txTimestamp = parseChainTime(tx.date, true);
    return { txHash: canonicalTxHashFromChain(Network.XRP, tx.hash, txHash), receivedAmount: amount, confirmations: confirms, toAddress, asset: AssetCode.XRP, fromAddress, outputs, inputs, txTimestamp };
  }
  private async verifyXmr(txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    // Reliable XMR verification MUST go through our own wallet RPC: only the wallet
    // can decrypt the received amount + subaddress for a txid. The daemon RPC
    // (get_tx_info) exposes neither recipient nor amount, so it is NOT used.
    const walletRpc = (process.env.XMR_WALLET_RPC_URL || env.XMR_WALLET_RPC_URL || '').replace(/\/$/, '');
    if (!walletRpc) throw new Error('XMR verification requires XMR_WALLET_RPC_URL (monero-wallet-rpc get_transfer_by_txid); daemon-only verification cannot determine recipient/amount');
    const parsed = await fetchJson(walletRpc, { jsonrpc: '2.0', id: 1, method: 'get_transfer_by_txid', params: { txid: txHash } }).catch((e:any) => { throw (e as any)?.code === 'RPC_ERROR' ? e : new RpcOutageError('XMR wallet-RPC get_transfer_by_txid failed: ' + String(e?.message ?? e).slice(0, 200)); });
    const transfers: any[] = parsed?.result?.transfers ?? [];
    const incoming = transfers.filter((t) => t?.type === 'in');
    if (!incoming.length) throw new Error('XMR tx not found in wallet (no incoming transfer for txid)');
    if (incoming.some((x: any) => x?.double_spend_seen)) throw new Error('XMR transfer double-spend seen; refusing to credit');
    const outputs: TxOutput[] = incoming.map((x: any, idx: number) => ({ toAddress: String(x.address ?? ''), amount: scaleDown(BigInt(x.amount ?? 0), 12), index: idx }));
    const t = expectedToAddress ? (incoming.find((x: any) => String(x.address ?? '').toLowerCase() === expectedToAddress.toLowerCase()) ?? incoming[0]) : incoming[0];
    // Amounts are atomic units (1e12). Confirmations come from the wallet transfer record.
    const confirms = Number(t.confirmations ?? 0);
    const toAddress = String(t.address ?? '');
    const expectedNet = expectedToAddress ? netToAddress({ txHash, receivedAmount: '0', confirmations: confirms, toAddress: expectedToAddress, asset: AssetCode.XMR, outputs }, expectedToAddress) : 0n;
    if (expectedToAddress && expectedNet <= 0n) throw new Error('XMR tx has no transfer paying expected deposit address ' + expectedToAddress + ' (not found)');
    const tsRaw = t.timestamp ?? incoming.find((x: any) => Number(x?.timestamp ?? 0) > 0)?.timestamp;
    const txTimestamp = parseChainTime(tsRaw);
    return {
      txTimestamp,
      txHash: canonicalTxHashFromChain(Network.MONERO, t.txid ?? t.txHash, txHash),
      receivedAmount: expectedToAddress ? scaleDown(expectedNet, 18) : outputs[0]!.amount,
      confirmations: confirms,
      toAddress: expectedToAddress ? (outputs.find((o) => o.toAddress.toLowerCase() === expectedToAddress.toLowerCase())?.toAddress ?? toAddress) : toAddress,
      asset: AssetCode.XMR,
      outputs,
    };
  }
  /**
   * Current on-chain native balance of an address as a decimal string in
   * asset units (18-scale parseable). FAIL CLOSED: RPC outages/errors throw
   * rather than reporting a fabricated balance. Used before locking escrow
   * from a ledger balance so coins that are not actually at the seller's
   * deposit address can never be locked.
   */
  async getAddressBalance(network: Network, asset: AssetCode, address: string, derivationIndex?: number): Promise<string> {
    if (network === Network.SEPOLIA || network === Network.ETHEREUM || network === Network.BSC) {
      const nativeAsset = network === Network.BSC ? AssetCode.BNB : AssetCode.ETH;
      if (asset !== nativeAsset) throw new Error('Only native EVM asset ' + nativeAsset + ' is supported on ' + network);
      const chain = network === Network.SEPOLIA ? sepolia : network === Network.BSC ? bsc : mainnet;
      let account: Address;
      try { account = getAddress(address.toLowerCase() as Address); } catch { throw new Error('Invalid EVM address for balance check'); }
      const providers = rpcProvidersRotating(network);
      advanceRpcRotation(network);
      if (!providers.length) throw new Error('RPC URL not configured for ' + network);
      let lastErr: any;
      for (const p of providers) {
        try {
          const client = createPublicClient({ chain, transport: http(p.url) });
          const balance = await client.getBalance({ address: account });
          noteRpcSuccessForUrl(network, p.url);
          return scaleDown(balance, 18);
        } catch (e: any) {
          lastErr = e;
          if (isRpcRateLimitError(e)) noteRpcRateLimited(network, p.url); else noteRpcFailureForUrl(network, p.url);
          if (!(isRpcRateLimitError(e) || e?.code === 'RPC_ERROR' || e?.name === 'HttpRequestError' || e?.name === 'TimeoutError')) throw e;
        }
      }
      throw new RpcOutageError('All EVM RPC providers failed for ' + network + ': ' + String(lastErr?.message ?? lastErr).slice(0, 200));
    }
    if (network === Network.SOLANA || network === Network.SOLANA_DEVNET) {
      if (asset !== AssetCode.SOL) throw new Error('Only native SOL balance is supported on ' + network);
      if (solanaRpcUrlsCollide()) throw new Error('SOLANA_RPC_URL and SOLANA_DEVNET_RPC_URL must differ; refusing Solana balance check (shared RPC conflates networks)');
      if (network === Network.SOLANA_DEVNET && !env.SOLANA_DEVNET_ENABLED) throw new Error('SOLANA_DEVNET balance check disabled (SOLANA_DEVNET_ENABLED=false)');
      const providers = rpcProvidersRotating(network);
      advanceRpcRotation(network);
      if (!providers.length) throw new Error('Solana RPC not configured for ' + network);
      let lastErr: any;
      for (const p of providers) {
        try {
          await assertSolanaCluster(p.url, network);
          const res = await fetchJson(p.url, { jsonrpc: '2.0', id: 1, method: 'getBalance', params: [address] });
          if (res?.error) throw new RpcOutageError('Solana getBalance error: ' + String(res.error?.message ?? JSON.stringify(res.error)).slice(0, 200));
          const lamports = BigInt(res?.result?.value ?? 0);
          noteRpcSuccessForUrl(network, p.url);
          return scaleDown(lamports, 9);
        } catch (e: any) {
          lastErr = e;
          if (isRpcRateLimitError(e)) noteRpcRateLimited(network, p.url); else noteRpcFailureForUrl(network, p.url);
          if (!(isRpcRateLimitError(e) || e?.code === 'RPC_ERROR' || e?.name === 'TypeError' || e?.name === 'TimeoutError')) throw e;
        }
      }
      throw lastErr instanceof RpcOutageError ? lastErr : new RpcOutageError('All Solana RPC providers failed for ' + network + ': ' + String(lastErr?.message ?? lastErr).slice(0, 200));
    }
    if (network === Network.BITCOIN) {
      if (asset !== AssetCode.BTC) throw new Error('Only native BTC balance is supported on ' + network);
      const rpc = (process.env.BTC_RPC_URL || rpcUrlFor(Network.BITCOIN) || '').replace(/\/$/, '') || undefined;
      const esploraBase = ((process.env.ESPLORA_API_URL || rpc || '').replace(/\/$/, '').replace(/\/tx$/, ''));
      if (esploraBase && (process.env.ESPLORA_API_URL || env.ESPLORA_API_URL || rpc?.includes('/tx'))) {
        let r: Response;
        try { r = await fetch(esploraBase + '/address/' + encodeURIComponent(address), { signal: AbortSignal.timeout(20_000) }); }
        catch (e: any) { throw new RpcOutageError('Esplora address fetch failed: ' + String(e?.message ?? e).slice(0, 200)); }
        if (!r.ok) throw new RpcOutageError('Esplora address HTTP ' + r.status);
        const data: any = await r.json();
        const cs = data?.chain_stats ?? {};
        const sats = BigInt(cs.funded_txo_sum ?? 0) - BigInt(cs.spent_txo_sum ?? 0);
        return scaleDown(sats > 0n ? sats : 0n, 8);
      }
      throw new Error('BTC Esplora API not configured for address balance check');
    }
    if (network === Network.XRP) {
      if (asset !== AssetCode.XRP) throw new Error('Only native XRP balance is supported on ' + network);
      const rpc = rpcUrlFor(Network.XRP) ?? 'https://s.altnet.rippletest.net:51234';
      let res: any;
      try { res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'account_info', params: [{ account: address, ledger_index: 'validated' }] }); }
      catch (e: any) { throw e instanceof RpcOutageError ? e : new RpcOutageError('XRP account_info failed: ' + String(e?.message ?? e).slice(0, 200)); }
      const errMsg = String(res?.result?.error ?? res?.error ?? '');
      if (errMsg === 'actNotFound') return '0';
      if (errMsg) throw new Error('XRP account_info failed: ' + errMsg);
      const drops = BigInt(String(res?.result?.account_data?.Balance ?? '0'));
      if (drops < 0n) throw new Error('XRP account_info returned a negative balance');
      return scaleDown(drops, 6);
    }
    if (network === Network.MONERO) {
      if (asset !== AssetCode.XMR) throw new Error('Only native XMR balance is supported on ' + network);
      const walletRpc = (process.env.XMR_WALLET_RPC_URL || env.XMR_WALLET_RPC_URL || '').replace(/\/$/, '');
      if (!walletRpc) throw new Error('XMR balance check requires XMR_WALLET_RPC_URL');
      const params: any = { account_index: 0 };
      if (derivationIndex != null) params.address_indices = [derivationIndex];
      let parsed: any;
      try { parsed = await fetchJson(walletRpc, { jsonrpc: '2.0', id: 1, method: 'get_balance', params }); }
      catch (e: any) { throw e instanceof RpcOutageError ? e : new RpcOutageError('XMR wallet-RPC get_balance failed: ' + String(e?.message ?? e).slice(0, 200)); }
      if (parsed?.error) throw new Error('XMR wallet-RPC get_balance failed: ' + String(parsed.error?.message ?? JSON.stringify(parsed.error)).slice(0, 200));
      const r = parsed?.result ?? {};
      let atomic = r.balance;
      if (derivationIndex != null && Array.isArray(r.per_subaddress)) {
        const sub = r.per_subaddress.find((s: any) => Number(s.address_index) === derivationIndex);
        if (sub) atomic = sub.balance;
      }
      return scaleDown(BigInt(atomic ?? 0), 12);
    }
    if (network === Network.TRON) {
      if (asset !== AssetCode.TRX) throw new Error('Only native TRX balance is supported on ' + network);
      const rpc = (rpcUrlFor(Network.TRON) ?? '').replace(/\/+$/, '');
      if (!rpc) throw new Error('TRON RPC not configured');
      const r = await tronPost(rpc, '/wallet/getaccount', { address: normalizeTronAddress(address), visible: true });
      // Real nodes return the account object at the top level (balance in sun);
      // unactivated accounts return {} (balance 0). Some fixtures wrap in result.
      const raw = r?.balance ?? r?.result?.balance ?? 0;
      const sun = BigInt(raw);
      return scaleDown(sun > 0n ? sun : 0n, 6);
    }
    throw new Error('Unsupported network for balance check: ' + network);
  }

  private async verifyTron(txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    const rpc = (rpcUrlFor(Network.TRON) ?? '').replace(/\/+$/, ''); if (!rpc) throw new Error('TRON RPC not configured');
    // Tron full nodes expose a REST HTTP API (/wallet/*), NOT JSON-RPC:
    // posting {method:'gettransactionbyid'} to a real node (e.g.
    // api.trongrid.io) returns no txID, so verification must use the REST
    // paths for every call. The stub RPC in tests emulates both.
    const tx = await tronGetTx(rpc, txHash);
    if (!tx?.txID) throw new Error('TRON tx not found');
    // The tx object alone proves only that it was submitted. Require the
    // on-chain receipt: contractRet must be present and exactly SUCCESS
    // (REVERT/OUT_OF_ENERGY/etc. moved no native coins into anyone's wallet).
    // REAL NODE SHAPES (verified live against Nile api.trongrid.io):
    //  - gettransactionbyid:  { txID, raw_data, ret:[{contractRet:'SUCCESS'}] }  (NO blockNumber)
    //  - gettransactioninfobyid: { id, blockNumber, receipt:{...} }             (no top-level contractRet for plain transfers)
    // Some nodes/fixtures put contractRet on info instead. Accept either
    // location, but require SOME explicit SUCCESS and reject any explicit
    // non-SUCCESS. Missing everywhere = not yet indexed -> outage (fail closed, retry).
    let info: any; try { info = await tronGetTxInfo(rpc, txHash); } catch (e:any) { if ((e as any)?.code === 'RPC_ERROR') throw e; throw new RpcOutageError('TRON gettransactioninfobyid failed: ' + String(e?.message ?? e).slice(0, 200)); }
    const contractRet = String(info?.contractRet ?? tx?.ret?.[0]?.contractRet ?? '');
    if (!contractRet) throw new RpcOutageError('TRON tx has no contractRet on info or tx.ret (not yet indexed/confirmed; outage, not a failed tx)');
    if (contractRet !== 'SUCCESS') throw new Error('TRON tx did not succeed (contractRet=' + contractRet + '); refusing to credit');
    // Fail closed on the tip lookup too: swallowing it defaulted the tx to
    // 1 confirmation, which the reorg sweep/handleReorg read as "vanished"
    // and reversed a real deposit on a mere Tron outage/rate-limit.
    let now: any; try { now = await tronGetNowBlock(rpc); } catch (e:any) { if ((e as any)?.code === 'RPC_ERROR') throw e; throw new RpcOutageError('TRON getnowblock failed: ' + String(e?.message ?? e).slice(0, 200)); }
    const tipNum = Number(now?.block_header?.raw_data?.number ?? now?.blockNumber ?? 0);
    // Block number lives on the INFO object (info.blockNumber) on real nodes;
    // tx.raw_data.blockNumber exists only in some fixtures. Try info first.
    const txNum = Number(info?.blockNumber ?? tx.raw_data?.blockNumber ?? tx.blockNumber ?? 0);
    const tip = txNum>0 ? Math.max(1, tipNum-txNum+1) : 1;
    if (!tipNum) throw new RpcOutageError('TRON getnowblock has no block number (outage, not proof of absence)');
    // Per-destination outputs for EVERY contract in the tx — never just
    // contract[0]. A multi-transfer Tron tx paying the pool/dust first and
    // the rest elsewhere must credit ONLY what landed on the credited
    // address; populating outputs/inputs lets creditTopUp /
    // processVerifiedDeposit run netToAddress against the expected address,
    // exactly like the BTC/Solana verifiers. Non-TransferContract (mixed
    // TRC-20) txs fail closed inside the parser.
    const canonicalTxHash = canonicalTxHashFromChain(Network.TRON, tx.txID, txHash);
    // TRON timestamps are milliseconds since epoch on info (blockTimeStamp) or raw_data.timestamp.
    const tronTsRaw = Number(info?.blockTimeStamp ?? tx?.raw_data?.timestamp ?? info?.blockTime ?? tx?.blockTime ?? 0);
    const txTimestamp = Number.isFinite(tronTsRaw) && tronTsRaw > 0 ? new Date(tronTsRaw > 1e11 ? tronTsRaw : tronTsRaw * 1000) : undefined;
    const { outputs, inputs } = tronTransfersFromTx(tx);
    if (!outputs.length) throw new Error('No TRX TransferContract in tx (TRC-20/other contracts unsupported)');
    if (expectedToAddress) {
      const expected = normalizeTronAddress(expectedToAddress);
      const paid = outputs.filter((o) => o.toAddress.toLowerCase() === expected.toLowerCase()).reduce((acc, o) => acc + parseDecimalBigIntLocal(o.amount), 0n);
      const spent = inputs.filter((i) => i.fromAddress.toLowerCase() === expected.toLowerCase()).reduce((acc, i) => acc + parseDecimalBigIntLocal(i.amount), 0n);
      if (paid - spent <= 0n) throw new Error('TRON tx has no transfer paying expected deposit address ' + expectedToAddress + ' (not found)');
      const first = outputs.find((o) => o.toAddress.toLowerCase() === expected.toLowerCase());
      // paid/spent are 18-decimal-scaled (parseDecimalBigIntLocal), so scale back at 18.
      return { txHash: canonicalTxHash, receivedAmount: scaleDown(paid - spent, 18), confirmations: tip, toAddress: first?.toAddress ?? expected, asset: AssetCode.TRX, outputs, inputs, txTimestamp, fromAddress: inputs[0]?.fromAddress };
    }
    // No expected address (legacy claim path): toAddress stays the FIRST
    // destination for owner lookup, but receivedAmount is NO LONGER the
    // cross-contract sum — it is exactly what paid that first address.
    // Credit paths re-derive the net figure per expected address from
    // outputs/inputs anyway; this keeps every other consumer honest too.
    const to = outputs[0]!.toAddress;
    const paidFirst = outputs.filter((o) => o.toAddress.toLowerCase() === to.toLowerCase()).reduce((acc, o) => acc + parseDecimalBigIntLocal(o.amount), 0n);
    const spentFirst = inputs.filter((i) => i.fromAddress.toLowerCase() === to.toLowerCase()).reduce((acc, i) => acc + parseDecimalBigIntLocal(i.amount), 0n);
    return { txHash: canonicalTxHash, receivedAmount: scaleDown(paidFirst - spentFirst, 18), confirmations: tip, toAddress: to, asset: AssetCode.TRX, outputs, inputs, txTimestamp, fromAddress: inputs[0]?.fromAddress };
  }
}
export const chainService = new ChainService();
export { normalizeTxHash, isValidTxHashFormat, canonicalTxHashFromChain } from '../utils/txHash.js';
export { scaleDown as _scaleDownForTests };
