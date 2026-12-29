
import { createPublicClient, http, type Address } from 'viem';
import { sepolia, mainnet, bsc } from 'viem/chains';
import { Network, AssetCode } from '@prisma/client';
import { rpcUrlFor } from '../config/networks.js';
import { env } from '../config/env.js';

/**
 * SERVER-SIDE chain verification. Browser/wagmi/RPC claims are NEVER trusted:
 * clients may submit only a txHash; amount/to/confirms are re-read here via RPC.
 * wagmi/viem in the browser is only for UX (wallet connect / sending to the
 * deposit address) — crediting happens exclusively after this service verifies.
 */
export interface TxOutput { toAddress: string; amount: string; }
export interface VerifiedTx { receivedAmount: string; confirmations: number; toAddress: string; asset: AssetCode; fromAddress?: string; reorged?: boolean; outputs?: TxOutput[]; }
/** Sum of outputs paying `toAddress` (exact address match, case-insensitive). 0n if none / no outputs parsed. */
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
export function btcOutputsFromEsploraTx(tx: any, expectedToAddress?: string): { receivedAmount: string; toAddress: string; outputs: TxOutput[] } {
  const outputs: TxOutput[] = (tx.vout ?? [])
    .filter((v: any) => v?.scriptpubkey_address)
    .map((v: any) => ({ toAddress: String(v.scriptpubkey_address), amount: scaleDown(BigInt(v.value ?? 0), 8) }));
  if (expectedToAddress) {
    const target = expectedToAddress.toLowerCase();
    let total = 0n;
    for (const o of outputs) if (o.toAddress.toLowerCase() === target) total += parseDecimalBigIntLocal(o.amount);
    const first = outputs.find((o) => o.toAddress.toLowerCase() === target);
    return { receivedAmount: scaleDown(total, 18), toAddress: first?.toAddress ?? '', outputs };
  }
  const first = outputs[0];
  const total = outputs.reduce((acc: bigint, o: TxOutput) => acc + parseDecimalBigIntLocal(o.amount), 0n);
  return { receivedAmount: total !== 0n ? scaleDown(total, 18) : '0', toAddress: first?.toAddress ?? '', outputs };
}
function scaleDown(raw: bigint, decimals: number): string {
  const neg = raw < 0n; const a = neg ? -raw : raw; const base = 10n ** BigInt(decimals);
  const w = a / base; const f = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  // pad fractional to 18-scale decimal string accepted by money utils (it parses any precision <=18)
  return (neg ? '-' : '') + w.toString() + (f ? '.' + f : '');
}
async function fetchJson(url: string, body: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('RPC HTTP ' + r.status);
  return r.json();
}
export class ChainService {
  async verifyTx(network: Network, txHash: string, expectedAsset?: AssetCode, expectedToAddress?: string): Promise<VerifiedTx> {
    if (network === Network.SEPOLIA || network === Network.ETHEREUM || network === Network.BSC) return this.verifyEvm(network, txHash, expectedAsset);
    if (network === Network.SOLANA || network === Network.SOLANA_DEVNET) return this.verifySolana(network, txHash);
    if (network === Network.BITCOIN) return this.verifyBtc(txHash, expectedToAddress);
    if (network === Network.XRP) return this.verifyXrp(txHash);
    if (network === Network.MONERO) return this.verifyXmr(txHash);
    if (network === Network.TRON) return this.verifyTron(txHash);
    throw new Error('Unsupported network for verification: ' + network);
  }
  private async verifyEvm(network: Network, txHash: string, expectedAsset?: AssetCode): Promise<VerifiedTx> {
    const rpc = rpcUrlFor(network); if (!rpc) throw new Error('RPC URL not configured for ' + network);
    const nativeAsset = network === Network.BSC ? AssetCode.BNB : AssetCode.ETH;
    if (expectedAsset && expectedAsset !== nativeAsset) throw new Error('Only native EVM asset ' + nativeAsset + ' is supported on ' + network);
    const chain = network === Network.SEPOLIA ? sepolia : network === Network.BSC ? bsc : mainnet;
    const client = createPublicClient({ chain, transport: http(rpc) });
    const actualChainId = await client.getChainId();
    if (actualChainId !== chain.id) throw new Error('Configured RPC chain ID mismatch for ' + network + ': expected ' + chain.id + ', received ' + actualChainId);
    const tx = await client.getTransaction({ hash: txHash as Address }).catch(() => null);
    const receipt = await client.getTransactionReceipt({ hash: txHash as Address }).catch(() => null);
    if (!tx || !receipt || receipt.status !== 'success') throw new Error('EVM tx not found or reverted');
    const latest = await client.getBlockNumber();
    const confirms = Number(latest - receipt.blockNumber + 1n);
    if (!tx.to || tx.value <= 0n) throw new Error('EVM transaction must be a successful native-coin transfer to an address');
    return { receivedAmount: scaleDown(tx.value, 18), confirmations: confirms, toAddress: tx.to, asset: nativeAsset, fromAddress: tx.from };
  }
  private async verifySolana(network: Network, txHash: string): Promise<VerifiedTx> {
    const rpc = rpcUrlFor(network); if (!rpc) throw new Error('Solana RPC not configured');
    const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }] });
    const tx = res?.result; if (!tx) throw new Error('Solana tx not found');
    const slotRes = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getSlot' });
    const slot = Number(slotRes?.result ?? tx.slot ?? 0);
    const confirms = Math.max(0, slot - Number(tx.slot ?? slot) + 1);
    let lamports = 0n; let to = '';
    for (const ix of tx.transaction?.message?.instructions ?? []) {
      if (ix?.program === 'system' && ix?.parsed?.type === 'transfer') { lamports = BigInt(ix.parsed.info.lamports ?? 0); to = String(ix.parsed.info.destination ?? ''); }
    }
    if (lamports > 0n) return { receivedAmount: scaleDown(lamports, 9), confirmations: confirms, toAddress: to, asset: AssetCode.SOL };
    throw new Error('No SOL transfer in tx (SPL token verification requires mint config)');
  }
  private async verifyBtc(txHash: string, expectedToAddress?: string): Promise<VerifiedTx> {
    const rpc = (process.env.BTC_RPC_URL || rpcUrlFor(Network.BITCOIN) || '').replace(/\/$/, '') || undefined;
    // Esplora (mempool.space-compatible) is the primary path. ESPLORA_API_URL is the
    // API base (e.g. https://mempool.space/testnet4/api). Outputs are parsed per-address
    // so multi-output txs (payment + change) credit exactly what pays our address.
    const esploraBase = ((process.env.ESPLORA_API_URL || rpc || '').replace(/\/$/, '').replace(/\/tx$/, ''));
    if (esploraBase && (process.env.ESPLORA_API_URL || env.ESPLORA_API_URL || rpc?.includes('/tx'))) {
      const r = await fetch(esploraBase + '/tx/' + txHash); if (!r.ok) throw new Error('BTC tx not found');
      const tx: any = await r.json();
      const tipR = await fetch(esploraBase + '/blocks/tip/height').catch(() => null);
      const tip = tipR?.ok ? Number(await tipR.text()) : null;
      const confirms = tx.status?.confirmed && tip ? tip - Number(tx.status.block_height) + 1 : 0;
      const parsed = btcOutputsFromEsploraTx(tx, expectedToAddress);
      if (expectedToAddress && parsed.receivedAmount === '0') throw new Error('BTC tx has no output paying expected deposit address ' + expectedToAddress);
      return { receivedAmount: parsed.receivedAmount, confirmations: confirms, toAddress: parsed.toAddress, asset: AssetCode.BTC, outputs: parsed.outputs };
    }
    if (rpc) {
      const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getrawtransaction', params: [txHash, true] });
      const tx = res?.result; if (!tx) throw new Error('BTC tx not found via Core RPC');
      const chain = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getblockchaininfo', params: [] });
      const tip = Number(chain?.result?.blocks ?? 0); const height = Number(tx.blockheight ?? 0);
      // Core RPC amounts are BTC decimals; parse every output, then credit only the
      // sum paying the expected deposit address when one is supplied.
      const outputs: TxOutput[] = (tx.vout ?? []).filter((v: any) => v?.scriptPubKey?.address).map((v: any) => ({ toAddress: String(v.scriptPubKey.address), amount: String(v.value ?? 0) }));
      const all = outputs.reduce((acc: bigint, o: TxOutput) => acc + parseDecimalBigIntLocal(o.amount), 0n);
      const received = expectedToAddress ? scaleDown(paidToAddress({ receivedAmount: '0', confirmations: 0, toAddress: '', asset: AssetCode.BTC, outputs }, expectedToAddress), 18) : scaleDown(all, 18);
      if (expectedToAddress && received === '0') throw new Error('BTC tx has no output paying expected deposit address ' + expectedToAddress);
      const first = expectedToAddress ? outputs.find((o) => o.toAddress.toLowerCase() === expectedToAddress.toLowerCase()) : outputs[0];
      return { receivedAmount: received, confirmations: height > 0 ? tip - height + 1 : 0, toAddress: first?.toAddress ?? '', asset: AssetCode.BTC, outputs };
    }
    throw new Error('BTC RPC not configured');
  }
  private async verifyXrp(txHash: string): Promise<VerifiedTx> {
    const rpc = rpcUrlFor(Network.XRP) ?? 'https://s.altnet.rippletest.net:51234';
    const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'tx', params: [{ transaction: txHash, binary: false }] });
    const tx = res?.result; if (!tx || tx.validated === false) throw new Error('XRP tx not found/unvalidated');
    const ledger = Number(tx.ledger_index ?? 0);
    let confirms = 0;
    try { const l = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'ledger', params: [{ ledger_index: 'validated', transactions: false }] }); confirms = Math.max(0, Number(l?.result?.ledger_index ?? ledger) - ledger + 1); } catch { confirms = 1; }
    const drops = BigInt(tx.DeliveredAmount?.value ?? tx.Amount?.value ?? tx.Amount ?? '0');
    return { receivedAmount: scaleDown(drops, 6), confirmations: confirms, toAddress: String(tx.Destination ?? ''), asset: AssetCode.XRP, fromAddress: String(tx.Account ?? '') };
  }
  private async verifyXmr(txHash: string): Promise<VerifiedTx> {
    // Reliable XMR verification MUST go through our own wallet RPC: only the wallet
    // can decrypt the received amount + subaddress for a txid. The daemon RPC
    // (get_tx_info) exposes neither recipient nor amount, so it is NOT used.
    const walletRpc = (process.env.XMR_WALLET_RPC_URL || env.XMR_WALLET_RPC_URL || '').replace(/\/$/, '');
    if (!walletRpc) throw new Error('XMR verification requires XMR_WALLET_RPC_URL (monero-wallet-rpc get_transfer_by_txid); daemon-only verification cannot determine recipient/amount');
    const parsed = await fetchJson(walletRpc, { jsonrpc: '2.0', id: 1, method: 'get_transfer_by_txid', params: { txid: txHash } }).catch(() => null);
    const transfers: any[] = parsed?.result?.transfers ?? [];
    const incoming = transfers.filter((t) => t?.type === 'in');
    if (!incoming.length) throw new Error('XMR tx not found in wallet (no incoming transfer for txid)');
    const t = incoming[0];
    if (t.double_spend_seen) throw new Error('XMR transfer double-spend seen; refusing to credit');
    // Amounts are atomic units (1e12). Confirmations come from the wallet transfer record.
    const confirms = Number(t.confirmations ?? 0);
    return {
      receivedAmount: scaleDown(BigInt(t.amount ?? 0), 12),
      confirmations: confirms,
      toAddress: String(t.address ?? ''),
      asset: AssetCode.XMR,
      outputs: [{ toAddress: String(t.address ?? ''), amount: scaleDown(BigInt(t.amount ?? 0), 12) }],
    };
  }
  private async verifyTron(txHash: string): Promise<VerifiedTx> {
    const rpc = rpcUrlFor(Network.TRON); if (!rpc) throw new Error('TRON RPC not configured');
    const res = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'gettransactionbyid', params: [txHash] });
    const tx = res?.result ?? res; if (!tx?.txID) throw new Error('TRON tx not found');
    const nowRes = await fetchJson(rpc, { jsonrpc: '2.0', id: 1, method: 'getnowblock', params: {} }).catch(() => null);
    const tipNum = Number(nowRes?.block_header?.raw_data?.number ?? 0); const txNum = Number(tx.raw_data?.blockNumber ?? tx.blockNumber ?? 0); const tip = txNum>0 ? Math.max(1, tipNum-txNum+1) : 1;
    const contractEntry = tx.raw_data?.contract?.[0] ?? {};
    // Native TRX only: TransferContract. TRC-20 token transfers are
    // TriggerSmartContract and are NOT verified here (fail-closed UNSUPPORTED).
    if (contractEntry.type && contractEntry.type !== 'TransferContract') {
      throw new Error('UNSUPPORTED: TRON verification supports native TRX only; got contract type ' + String(contractEntry.type));
    }
    const contract = contractEntry.parameter?.value ?? {};
    const sun = BigInt(contract.amount ?? 0);
    return { receivedAmount: scaleDown(sun, 6), confirmations: tip, toAddress: String(contract.to_address ?? ''), asset: AssetCode.TRX };
  }
}
export const chainService = new ChainService();
export { scaleDown as _scaleDownForTests };
