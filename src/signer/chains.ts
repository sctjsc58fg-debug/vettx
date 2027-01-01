/**
 * Native-only sign + broadcast. Used exclusively by the signer process.
 * Tokens (ERC-20 / TRC-20 / SPL) are rejected by the HTTP layer before reaching here.
 */
import { createHash } from 'node:crypto';
import { createWalletClient, createPublicClient, http, type Address, type Hex, getAddress, keccak256 } from 'viem';
import bs58 from 'bs58';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia, mainnet, bsc } from 'viem/chains';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import * as secp from 'tiny-secp256k1';
import { payments, networks, Psbt } from 'bitcoinjs-lib';
import { ECPairFactory } from 'ecpair';
const ECPair = ECPairFactory(secp);
import { Network, AssetCode } from '@prisma/client';
import { parseDecimalToBigInt } from '../utils/money.js';
import { p2wpkhAddress, type DerivedKeys } from '../utils/address.js';

/**
 * Normalise any Tron address form (base58 T..., 41-hex, bare 20-byte hex)
 * to canonical base58check. The signer process cannot import
 * chain.service (it pulls the API env), so the conversion lives here:
 * hex -> base58check via double-sha256 checksum over the 21-byte payload.
 */
export function normalizeTronAddressLocal(addr: string): string {
  const a = String(addr ?? '').trim();
  if (!a) return a;
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return a;
  const hex = a.replace(/^0x/i, '');
  const payload = /^[0-9a-fA-F]{42}$/.test(hex) ? Buffer.from(hex.toLowerCase(), 'hex')
    : /^[0-9a-fA-F]{40}$/.test(hex) ? Buffer.concat([Buffer.from([0x41]), Buffer.from(hex.toLowerCase(), 'hex')])
    : null;
  if (!payload) return a;
  const c1 = createHash('sha256').update(payload).digest();
  const c2 = createHash('sha256').update(c1).digest();
  try { return bs58.encode(Buffer.concat([payload, c2.subarray(0, 4)])); } catch { return a; }
}

// --- Dual-provider RPC rotation (Alchemy <-> QuickNode), signer side ---
// The signer cannot import config/env (it parses the full API env), so the
// rotation pool is rebuilt here from process.env with the same semantics as
// src/config/networks.ts.rpcProvidersFor: ALCHEMY_API_KEY slug URLs,
// QUICKNODE_RPC_URL_<CHAIN> endpoints, and a pinned explicit *_RPC_URL join
// the rotation; round-robin advances per broadcast and a 429/outage cools a
// provider down so the other answers. Broadcasts are signed ONCE per attempt
// (onSigned persists the hash before submit) — failover only retries when the
// failure happened BEFORE signing/submit, never re-sends a signed tx.
const signerRpcRotation = new Map<Network, number>();
const signerRpcCooldown = new Map<string, number>();
const SIGNER_RPC_SLUGS: Partial<Record<Network, string>> = {
  [Network.SEPOLIA]: 'eth-sepolia',
  [Network.ETHEREUM]: 'eth-mainnet',
  [Network.BSC]: 'bnb-mainnet',
  [Network.SOLANA]: 'solana-mainnet',
  [Network.SOLANA_DEVNET]: 'solana-devnet',
};
const SIGNER_PUBLIC_DEFAULT_HOSTS = new Set([
  'ethereum-rpc.publicnode.com', 'bsc-rpc.publicnode.com',
  'api.mainnet-beta.solana.com', 'api.devnet.solana.com', 's1.ripple.com',
]);
function signerAlchemyRpcUrl(n: Network): string | undefined {
  const key = (process.env.ALCHEMY_API_KEY || '').trim();
  const slug = SIGNER_RPC_SLUGS[n];
  if (!key || !slug) return undefined;
  return 'https://' + slug + '.g.alchemy.com/v2/' + encodeURIComponent(key);
}
function signerQuickNodeRpcUrl(n: Network): string | undefined {
  const field = ({
    [Network.ETHEREUM]: 'QUICKNODE_RPC_URL_ETHEREUM',
    [Network.SEPOLIA]: 'QUICKNODE_RPC_URL_SEPOLIA',
    [Network.BSC]: 'QUICKNODE_RPC_URL_BSC',
    [Network.SOLANA]: 'QUICKNODE_RPC_URL_SOLANA',
    [Network.SOLANA_DEVNET]: 'QUICKNODE_RPC_URL_SOLANA_DEVNET',
  } as Partial<Record<Network, string>>)[n];
  if (!field) return undefined;
  const v = (process.env[field] || '').trim();
  return v || undefined;
}
function signerIsPublicDefault(url: string | undefined): boolean {
  if (!url) return true;
  try { return SIGNER_PUBLIC_DEFAULT_HOSTS.has(new URL(url).hostname.toLowerCase()); } catch { return true; }
}
function signerRpcProviders(n: Network): Array<{ provider: string; url: string }> {
  const explicit = ({
    [Network.SEPOLIA]: process.env.SEPOLIA_RPC_URL,
    [Network.ETHEREUM]: process.env.ETH_RPC_URL,
    [Network.BSC]: process.env.BSC_RPC_URL,
    [Network.TRON]: process.env.TRON_RPC_URL,
    [Network.BITCOIN]: process.env.BTC_RPC_URL,
    [Network.SOLANA]: process.env.SOLANA_RPC_URL || undefined,
    [Network.SOLANA_DEVNET]: process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com',
    [Network.XRP]: process.env.XRP_RPC_URL,
    [Network.MONERO]: process.env.XMR_RPC_URL,
  } as Partial<Record<Network, string | undefined>>)[n];
  const out: Array<{ provider: string; url: string }> = [];
  const add = (provider: string, url: string | undefined) => {
    const u = (url ?? '').trim();
    if (u && !out.some((p) => p.url === u)) out.push({ provider, url: u });
  };
  add('alchemy', signerAlchemyRpcUrl(n));
  add('quicknode', signerQuickNodeRpcUrl(n));
  const mode = (process.env.RPC_PROVIDER_MODE || 'auto').trim().toLowerCase();
  if (explicit && !signerIsPublicDefault(explicit)) {
    const h = (() => { try { return new URL(explicit).hostname.toLowerCase(); } catch { return ''; } })();
    const prov = h.includes('alchemy') ? 'alchemy' : h.includes('quiknode') ? 'quicknode' : 'explicit';
    if (mode === 'auto' || mode === prov) add(prov, explicit);
  }
  const filtered = mode === 'alchemy' ? out.filter((p) => p.provider === 'alchemy')
    : mode === 'quicknode' ? out.filter((p) => p.provider === 'quicknode')
    : mode === 'explicit' ? out.filter((p) => p.provider === 'explicit')
    : out;
  if (filtered.length && filtered !== out) { out.length = 0; out.push(...filtered); }
  if (!out.length && explicit && signerIsPublicDefault(explicit)) add('public', explicit);
  return out;
}
function signerRpcCooldownSec(kind: string): number {
  const raw = kind === 'rate-limit' ? process.env.RPC_RATE_LIMIT_COOLDOWN_SEC : process.env.RPC_FAILURE_COOLDOWN_SEC;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : kind === 'rate-limit' ? 60 : 15;
}
function signerNextRpc(n: Network): string | undefined {
  const all = signerRpcProviders(n);
  if (!all.length) return undefined;
  const start = (signerRpcRotation.get(n) ?? 0) % all.length;
  signerRpcRotation.set(n, (signerRpcRotation.get(n) ?? 0) + 1);
  const rotated = [...all.slice(start), ...all.slice(0, start)];
  const now = Date.now();
  const healthy = rotated.filter((p) => (signerRpcCooldown.get(n + ':' + p.url) ?? 0) <= now);
  return (healthy.length ? healthy[0]! : rotated[0]!).url;
}
function signerNoteRpc(n: Network, url: string | undefined, ok: boolean, rateLimited: boolean): void {
  if (!url) return;
  const key = n + ':' + url;
  if (ok) signerRpcCooldown.delete(key);
  else if (rateLimited) signerRpcCooldown.set(key, Date.now() + signerRpcCooldownSec('rate-limit') * 1000);
  else signerRpcCooldown.set(key, Date.now() + signerRpcCooldownSec('failure') * 1000);
}
function signerIsRateLimit(e: unknown): boolean {
  const m = String((e as any)?.message ?? e ?? '').toLowerCase();
  return /\b429\b|rate.?limit|too many requests|over capacity|quota|exceeded|-32005|request rate/i.test(m);
}
function rpcUrlFor(n: Network): string | undefined {
  const rotating = signerNextRpc(n);
  if (rotating) return rotating;
  const map: Partial<Record<Network, string | undefined>> = {
    [Network.SEPOLIA]: process.env.SEPOLIA_RPC_URL,
    [Network.ETHEREUM]: process.env.ETH_RPC_URL,
    [Network.BSC]: process.env.BSC_RPC_URL,
    [Network.TRON]: process.env.TRON_RPC_URL,
    [Network.BITCOIN]: process.env.BTC_RPC_URL,
    // No cross-network fallback: SOLANA_DEVNET must never silently use the
    // mainnet URL (or vice versa) -- that is the shared-RPC double credit.
    // An unset URL fails closed in solNativeSend's genesis pin below.
    [Network.SOLANA]: process.env.SOLANA_RPC_URL || undefined,
    // Separate devnet RPC (never the mainnet URL); genesis-pinned in solNativeSend.
    [Network.SOLANA_DEVNET]: process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com',
    [Network.XRP]: process.env.XRP_RPC_URL,
    [Network.MONERO]: process.env.XMR_RPC_URL,
  };
  return map[n] || undefined;
}


function decToRaw(amount: string, decimals: number): bigint {
  const scaled = parseDecimalToBigInt(amount);
  return scaled / (10n ** BigInt(18 - decimals));
}

function assertPositive(amount: string): void {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) {
    throw Object.assign(new Error('Amount must be > 0'), { code: 'INVALID_AMOUNT' });
  }
}

function envNum(name: string): number {
  const v = Number(process.env[name] || 0);
  return Number.isFinite(v) && v > 0 ? v : 0;
}
function gweiToWei(gwei: number): bigint {
  return BigInt(Math.round(gwei * 1e9));
}
function feeTooHigh(message: string): Error {
  return Object.assign(new Error(message), { code: 'FEE_TOO_HIGH' });
}

/** Called with the canonical signed txHash BEFORE broadcast (persist-before-send; see idempotency.recordSignedBroadcast). */
export type OnSignedTx = (txHash: string) => Promise<void> | void;

export async function evmNativeSend(args: {
  network: Network;
  privateKey: string;
  to: string;
  amount: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  assertPositive(args.amount);
  const rpc = rpcUrlFor(args.network);
  if (!rpc) throw Object.assign(new Error('RPC URL not configured for ' + args.network), { code: 'BROADCAST_FAILED' });
  // Track whether signing/submit began (onSigned persisted the hash): a
  // failure after that point must NEVER fail over — re-signing/re-sending
  // could double-pay. Failover below only covers pre-sign failures.
  let signed = false;
  const argsTracked = { ...args, onSigned: async (h: string) => { signed = true; await args.onSigned?.(h); } };
  try {
    const h = await evmNativeSendVia(rpc, argsTracked);
    signerNoteRpc(args.network, rpc, true, false);
    return h;
  } catch (e: any) {
    signerNoteRpc(args.network, rpc, false, signerIsRateLimit(e));
    // Pre-sign/pre-submit failures only (estimation, fee caps, nonce/chain
    // reads) may fail over to the other provider's endpoint: nothing was
    // signed or submitted yet (onSigned persists the hash BEFORE submit, and
    // evmNativeSendVia only calls it inside the try below). A failure after
    // signing/submit is NEVER retried here — the signed hash is the proof.
    if (!signed && (e?.code === 'BROADCAST_FAILED' || signerIsRateLimit(e))) {
      const fallback = signerNextRpc(args.network);
      if (fallback && fallback !== rpc) {
        try { const h = await evmNativeSendVia(fallback, argsTracked); signerNoteRpc(args.network, fallback, true, false); return h; }
        catch (e2: any) { signerNoteRpc(args.network, fallback, false, signerIsRateLimit(e2)); throw e2; }
      }
    }
    throw e;
  }
}
async function evmNativeSendVia(rpc: string, args: {
  network: Network;
  privateKey: string;
  to: string;
  amount: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  const chain = args.network === Network.SEPOLIA ? sepolia : args.network === Network.BSC ? bsc : mainnet;
  const to = getAddress(args.to);
  const account = privateKeyToAccount(args.privateKey as Hex);
  const wallet = createWalletClient({ account, chain, transport: http(rpc) });
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const value = decToRaw(args.amount, 18);

  // Fee estimation + spike caps (Part 2). Caps from signer env; 0 = disabled.
  // Abort BEFORE signing/sending when the estimate exceeds a configured cap, so a
  // fee spike can never drain value unpredictably; callers surface FEE_TOO_HIGH and
  // the ledger claim is rolled back / retried by reconciliation.
  const maxFeeWei = envNum('EVM_MAX_FEE_GWEI') ? gweiToWei(envNum('EVM_MAX_FEE_GWEI')) : 0n;
  const maxPrioWei = envNum('EVM_MAX_PRIORITY_GWEI') ? gweiToWei(envNum('EVM_MAX_PRIORITY_GWEI')) : 0n;
  const bufferPct = BigInt(Math.max(0, Math.round(Number(process.env.EVM_GAS_BUFFER_PCT || 20)) || 0));
  let gas: bigint;
  try {
    gas = await pub.estimateGas({ account: account.address, to, value });
  } catch (e: any) {
    const msg = String(e?.message || e);
    // Insufficient balance at estimate time is a POSITIVE pre-broadcast
    // refusal (definite) -- callers must not run amount-matching discovery.
    if (/insufficient funds/i.test(msg)) throw Object.assign(new Error('EVM gas estimation failed (insufficient funds): ' + msg), { code: 'INSUFFICIENT_FUNDS' });
    throw Object.assign(new Error('EVM gas estimation failed: ' + msg), { code: 'BROADCAST_FAILED' });
  }
  gas = gas + (gas * bufferPct) / 100n;
  const txParams: Record<string, unknown> = { to: to as Address, value, gas };
  let estimated = false;
  try {
    const fees = await pub.estimateFeesPerGas({ type: 'eip1559' });
    if (maxFeeWei > 0n && fees.maxFeePerGas > maxFeeWei) {
      throw feeTooHigh(`EVM estimated maxFeePerGas ${fees.maxFeePerGas} wei exceeds EVM_MAX_FEE_GWEI cap`);
    }
    if (maxPrioWei > 0n && fees.maxPriorityFeePerGas > maxPrioWei) {
      throw feeTooHigh(`EVM estimated maxPriorityFeePerGas ${fees.maxPriorityFeePerGas} wei exceeds EVM_MAX_PRIORITY_GWEI cap`);
    }
    txParams.maxFeePerGas = fees.maxFeePerGas;
    txParams.maxPriorityFeePerGas = fees.maxPriorityFeePerGas;
    estimated = true;
  } catch (e: any) {
    if (e?.code === 'FEE_TOO_HIGH') throw e;
    // Legacy fallback (e.g. BSC): gasPrice estimation + cap.
    try {
      const gasPrice = await pub.getGasPrice();
      if (maxFeeWei > 0n && gasPrice > maxFeeWei) {
        throw feeTooHigh(`EVM estimated gasPrice ${gasPrice} wei exceeds EVM_MAX_FEE_GWEI cap`);
      }
      txParams.gasPrice = gasPrice;
    } catch (e2: any) {
      if (e2?.code === 'FEE_TOO_HIGH') throw e2;
      // No fee estimate available: fall through to wallet defaults (node-side estimate).
    }
  }
  void estimated;
  // viem's walletClient.signTransaction signs locally and does NOT fetch a
  // nonce (only chainId). Without an explicit nonce every send from an address
  // is signed with nonce 0, so anything after its first tx is rejected as a
  // nonce-too-low/replacement and never lands. Read the PENDING nonce so
  // back-to-back sends from the hot wallet queue instead of colliding.
  // This is a pre-sign read: on failure nothing is signed/submitted, so
  // BROADCAST_FAILED lets evmNativeSend fail over to the other provider.
  let nonce: number;
  try {
    nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
  } catch (e: any) {
    const msg = String(e?.message || e);
    throw Object.assign(new Error('EVM nonce lookup failed: ' + msg), { code: 'BROADCAST_FAILED' });
  }
  txParams.nonce = nonce;
  // Sign first, persist the exact hash, THEN broadcast: a crash/timeout after
  // submit can then be proven by THIS hash only, never by a look-alike tx.
  const serialized = await wallet.signTransaction(txParams as never);
  const signedHash = keccak256(serialized);
  await args.onSigned?.(signedHash);
  const hash = await wallet.sendRawTransaction({ serializedTransaction: serialized });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw Object.assign(new Error('EVM tx reverted: ' + hash), { code: 'BROADCAST_FAILED' });
  }
  return hash;
}

// Genesis-hash cluster identity (mirrors config/networks.ts SOLANA_GENESIS_HASHES).
const SOLANA_GENESIS_HASHES: Partial<Record<Network, string>> = {
  [Network.SOLANA]: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  [Network.SOLANA_DEVNET]: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};

export async function solNativeSend(args: {
  keypair: Keypair;
  rpc: string;
  network: Network;
  to: string;
  amount: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  assertPositive(args.amount);
  const lamports = decToRaw(args.amount, 9);
  const conn = new Connection(args.rpc, 'confirmed');
  // Pin cluster by genesis hash BEFORE signing/broadcasting: a devnet RPC
  // must never broadcast (or be credited as) mainnet SOLANA, or vice versa.
  const expectedGenesis = SOLANA_GENESIS_HASHES[args.network];
  if (!expectedGenesis) throw Object.assign(new Error('Unsupported Solana network: ' + args.network), { code: 'UNSUPPORTED' });
  const actualGenesis = await conn.getGenesisHash().catch(() => '');
  if (actualGenesis !== expectedGenesis) throw Object.assign(new Error('Solana RPC cluster mismatch for ' + args.network + ': genesis hash ' + (actualGenesis || '(unreachable)') + ' != expected ' + expectedGenesis + '; refusing to broadcast'), { code: 'UNSUPPORTED' });
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: args.keypair.publicKey,
      toPubkey: new PublicKey(args.to),
      lamports: Number(lamports),
    }),
  );
  tx.feePayer = args.keypair.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.sign(args.keypair);
  if (!tx.signature) throw Object.assign(new Error('Solana signing produced no signature'), { code: 'BROADCAST_FAILED' });
  await args.onSigned?.(bs58.encode(tx.signature));
  const sig = await conn.sendRawTransaction(tx.serialize());
  const conf = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (conf.value.err) {
    throw Object.assign(new Error('Solana tx failed: ' + JSON.stringify(conf.value.err)), { code: 'BROADCAST_FAILED' });
  }
  return sig;
}

export async function xrpSend(args: {
  account: string;
  privateKey: Buffer;
  to: string;
  amount: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  assertPositive(args.amount);
  const rpc = process.env.XRP_WS_URL || rpcUrlFor(Network.XRP) || 'wss://s1.ripple.com';
  const { Client } = await import('xrpl');
  const { xrpWalletFromPrivateKey, xrpSignPayment } = await import('../utils/xrpWallet.mjs');
  // Raw-key Wallet construction; throws a definite UNSUPPORTED error (nothing
  // broadcast) if the key does not derive exactly args.account. See xrpWallet.mjs.
  const { wallet } = xrpWalletFromPrivateKey(args.privateKey, args.account);
  const drops = decToRaw(args.amount, 6);
  const client = new Client(rpc);
  try {
    await client.connect();
    const prepared = await client.autofill({
      TransactionType: 'Payment',
      Account: args.account,
      Destination: args.to,
      Amount: drops.toString(),
    });
    const signed = xrpSignPayment(wallet, prepared as never);
    if (signed.hash) await args.onSigned?.(String(signed.hash));
    const submitted = await client.submit(signed.tx_blob);
    const hash = String((submitted as any).result?.hash ?? '');
    if (!hash) throw Object.assign(new Error('XRP submit returned no hash'), { code: 'BROADCAST_FAILED' });
    return hash;
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}
export async function btcNativeSend(args: {
  privateKey: Buffer;
  toAddress: string;
  amount: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  assertPositive(args.amount);
  const esplora = (process.env.ESPLORA_API_URL || '').replace(/\/$/, '');
  if (!esplora) throw Object.assign(new Error('BTC send requires ESPLORA_API_URL'), { code: 'BROADCAST_FAILED' });
  const btcNet = process.env.BTC_NETWORK || 'testnet';
  const hrp = btcNet === 'mainnet' ? 'bc' : btcNet === 'regtest' ? 'bcrt' : 'tb';
  const pubkey = Buffer.from(secp.pointFromScalar(args.privateKey, true) as Uint8Array);
  const fromAddress = p2wpkhAddress(pubkey, hrp);
  const amountSat = decToRaw(args.amount, 8);
  const utxoRes = await fetch(esplora + '/address/' + fromAddress + '/utxo', { signal: AbortSignal.timeout(20_000) });
  if (!utxoRes.ok) throw Object.assign(new Error('Esplora UTXO HTTP ' + utxoRes.status), { code: 'BROADCAST_FAILED' });
  const utxos = (await utxoRes.json()) as any[];
  const netObj = hrp === 'bc' ? networks.bitcoin : networks.testnet;
  const signer = ECPair.fromPrivateKey(args.privateKey);
  const p2wpkh = payments.p2wpkh({ pubkey, network: netObj });
  const psbt = new Psbt({ network: netObj });
  let selected = 0n;
  const feeRate = BigInt(Math.max(1, Math.round(Number(process.env.BTC_FEE_SAT_VBYTE || 10))));
  const estFee = (nIn: number, nOut: number) => feeRate * BigInt(10 + nIn * 68 + nOut * 31);
  const maxFeeRate = Number(process.env.BTC_MAX_FEE_SAT_VBYTE || 0);
  if (maxFeeRate > 0 && Number(feeRate) > maxFeeRate) {
    throw Object.assign(new Error(`BTC feerate ${feeRate} sat/vB exceeds BTC_MAX_FEE_SAT_VBYTE cap ${maxFeeRate}`), { code: 'FEE_TOO_HIGH' });
  }
  let nIn = 0;
  for (const u of utxos) {
    const val = BigInt(u.value);
    psbt.addInput({
      hash: String(u.txid),
      index: Number(u.vout),
      witnessUtxo: { script: Buffer.from(p2wpkh.output as Uint8Array), value: Number(val) as never },
    });
    nIn++;
    selected += val;
    if (selected >= amountSat + estFee(nIn, 2)) break;
  }
  if (selected < amountSat) {
    throw Object.assign(new Error('Insufficient BTC UTXO balance at ' + fromAddress), { code: 'INSUFFICIENT_FUNDS' });
  }
  const fee = estFee(nIn, 2);
  const change = selected - amountSat - fee;
  // Change returns to the same derived address (documented).
  psbt.addOutput({ address: args.toAddress, value: Number(amountSat) as never });
  if (change > 546n) psbt.addOutput({ address: fromAddress, value: Number(change) as never });
  for (let i = 0; i < nIn; i++) psbt.signInput(i, signer);
  psbt.finalizeAllInputs();
  const extracted = psbt.extractTransaction();
  await args.onSigned?.(extracted.getId());
  const rawTx = extracted.toHex();
  const bcRes = await fetch(esplora + '/tx', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: rawTx, signal: AbortSignal.timeout(20_000) });
  if (!bcRes.ok) {
    throw Object.assign(new Error('Esplora broadcast HTTP ' + bcRes.status), { code: 'BROADCAST_FAILED' });
  }
  return String(await bcRes.text()).trim();
}

export async function tronNativeSend(args: {
  privateKey: Buffer;
  fromAddress: string;
  toAddress: string;
  amount: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  assertPositive(args.amount);
  const rpc = (process.env.TRON_RPC_URL || '').replace(/\/+$/, '');
  if (!rpc) throw Object.assign(new Error('TRON_RPC_URL not configured'), { code: 'BROADCAST_FAILED' });
  const sun = decToRaw(args.amount, 6); // 1 TRX = 1e6 sun
  // tronWeb-style: to_address/owner_address as base58 (visible:true below
  // returns the tx in base58 form). A hex42 to_address would be rejected
  // or misrouted by the node, so normalise to base58 first.
  const toB58 = normalizeTronAddressLocal(args.toAddress);
  const fromB58 = normalizeTronAddressLocal(args.fromAddress);
  const tronKey = (process.env.TRON_API_KEY || '').trim();
  const tronHdr: Record<string, string> = tronKey ? { 'TRON-PRO-API-KEY': tronKey } : {};
  const createRes = await fetch(rpc + '/wallet/createtransaction', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...tronHdr },
    body: JSON.stringify({
      owner_address: fromB58,
      to_address: toB58,
      amount: Number(sun),
      visible: true,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!createRes.ok) throw Object.assign(new Error('TRON createtransaction HTTP ' + createRes.status), { code: 'BROADCAST_FAILED' });
  const tx: any = await createRes.json();
  if (tx.Error || !tx.raw_data_hex) {
    const msg = String(tx.Error || tx.message || JSON.stringify(tx).slice(0, 200));
    if (/balance|insufficient/i.test(msg)) throw Object.assign(new Error(msg), { code: 'INSUFFICIENT_FUNDS' });
    throw Object.assign(new Error('TRON create failed: ' + msg), { code: 'BROADCAST_FAILED' });
  }
  const rawDataHex = String(tx.raw_data_hex);
  const hash = createHash('sha256').update(Buffer.from(rawDataHex, 'hex')).digest();
  // Recoverable signature: Tron requires the recovery id appended to the
  // 64-byte signature (65 bytes total). sign() returns NO recovery id, so
  // the old guess-loop (which probed recovery ids 0..3 against a plain
  // signature and fell back to rec=0) produced invalid signatures ~half
  // the time. signRecoverable returns {signature, recoveryId} directly.
  const sigObj: any = (secp as any).signRecoverable?.(hash, args.privateKey);
  if (!sigObj?.signature || typeof sigObj.recoveryId !== 'number') throw Object.assign(new Error('TRON secp signRecoverable failed'), { code: 'BROADCAST_FAILED' });
  const sigBytes = Buffer.from(sigObj.signature);
  const rec = sigObj.recoveryId;
  // Defence in depth: prove the recovery id yields our own public key
  // before broadcasting a tx we cannot take back.
  const pub = Buffer.from(secp.pointFromScalar(args.privateKey, true) as Uint8Array);
  let recOk = false;
  try {
    const recovered = Buffer.from((secp as any).recover(hash, sigBytes, rec, true));
    recOk = recovered.length === pub.length && Buffer.compare(recovered, pub) === 0;
  } catch { recOk = false; }
  if (!recOk) throw Object.assign(new Error('TRON signature recovery check failed'), { code: 'BROADCAST_FAILED' });
  const signatureHex = Buffer.concat([sigBytes, Buffer.from([rec])]).toString('hex');
  await args.onSigned?.(String(tx.txID || hash.toString('hex')));
  const signedTx = { ...tx, signature: [signatureHex] };
  const bcRes = await fetch(rpc + '/wallet/broadcasttransaction', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...tronHdr },
    body: JSON.stringify(signedTx),
    signal: AbortSignal.timeout(20_000),
  });
  if (!bcRes.ok) throw Object.assign(new Error('TRON broadcast HTTP ' + bcRes.status), { code: 'BROADCAST_FAILED' });
  const bc: any = await bcRes.json();
  if (!bc.result) {
    const bmsg = String(bc.message || bc.code || '');
    if (/balance|insufficient|not enough/i.test(bmsg)) throw Object.assign(new Error(bmsg), { code: 'INSUFFICIENT_FUNDS' });
    throw Object.assign(new Error('TRON broadcast failed: ' + bmsg), { code: 'BROADCAST_FAILED' });
  }
  const outHash = String(bc.txid || tx.txID || hash.toString('hex'));
  if (!outHash) throw Object.assign(new Error('TRON broadcast returned no tx hash'), { code: 'BROADCAST_FAILED' });
  return outHash;
}

/**
 * Broadcast an XMR transfer from the custodial monero-wallet-rpc wallet.
 *
 * All platform XMR subaddresses live under a single wallet account
 * (account_index 0). Subaddresses do not have independent private spend
 * keys in this model — the wallet spends from the shared account balance.
 * Per-user isolation is enforced by the application ledger + reserved
 * subaddress indices (pool = 0, users = 1+), not by separate keys.
 *
 * Optional accountIndex is accepted for future multi-account layouts;
 * default remains 0 (the only account this deployment uses).
 */
export async function xmrWalletSend(args: { to: string; amount: string; accountIndex?: number; onSigned?: OnSignedTx }): Promise<string> {
  assertPositive(args.amount);
  const url = process.env.XMR_WALLET_RPC_URL;
  if (!url) throw Object.assign(new Error('XMR_WALLET_RPC_URL not configured'), { code: 'BROADCAST_FAILED' });
  const atomic = decToRaw(args.amount, 12);
  const accountIndex =
    Number.isInteger(args.accountIndex) && (args.accountIndex as number) >= 0
      ? (args.accountIndex as number)
      : 0;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'transfer',
      params: {
        destinations: [{ amount: Number(atomic), address: args.to }],
        account_index: accountIndex,
        priority: 0,
        do_not_relay: false,
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw Object.assign(new Error('XMR wallet RPC HTTP ' + res.status), { code: 'BROADCAST_FAILED' });
  const j: any = await res.json();
  if (j?.error) throw Object.assign(new Error('XMR transfer failed: ' + JSON.stringify(j.error)), { code: 'BROADCAST_FAILED' });
  const hash = String(j?.result?.tx_hash ?? '');
  // monero-wallet-rpc relays atomically inside `transfer` (no sign/broadcast
  // split), so the hash can only be recorded immediately on return -- still
  // before COMPLETED is written or the API is answered. Exact-hash discovery
  // remains fail-closed if this call itself times out (no look-alike match).
  if (hash) await args.onSigned?.(hash);
  return hash;
}

/** Native asset pairs only. */
export function isNativePair(network: Network, asset: AssetCode): boolean {
  const map: Partial<Record<Network, AssetCode[]>> = {
    [Network.SEPOLIA]: [AssetCode.ETH],
    [Network.ETHEREUM]: [AssetCode.ETH],
    [Network.BSC]: [AssetCode.BNB],
    [Network.BITCOIN]: [AssetCode.BTC],
    [Network.SOLANA]: [AssetCode.SOL],
    [Network.SOLANA_DEVNET]: [AssetCode.SOL],
    [Network.XRP]: [AssetCode.XRP],
    [Network.TRON]: [AssetCode.TRX],
    [Network.MONERO]: [AssetCode.XMR],
  };
  return (map[network] ?? []).includes(asset);
}

export async function signAndBroadcast(args: {
  keys: DerivedKeys;
  network: Network;
  asset: AssetCode;
  amount: string;
  toAddress: string;
  onSigned?: OnSignedTx;
}): Promise<string> {
  const { keys, network, amount, toAddress, onSigned } = args;
  if (network === Network.SEPOLIA || network === Network.ETHEREUM || network === Network.BSC) {
    return evmNativeSend({ network, privateKey: keys.evmPrivateKey, to: toAddress, amount, onSigned });
  }
  if (network === Network.SOLANA || network === Network.SOLANA_DEVNET) {
    // Rotating provider (Alchemy <-> QuickNode); genesis-pinned inside
    // solNativeSend. Pre-sign failures (cluster pin / blockhash fetch 429s)
    // fail over to the other provider; post-sign failures never retry.
    const rpc = rpcUrlFor(network);
    if (!rpc) throw Object.assign(new Error('Solana RPC not configured'), { code: 'BROADCAST_FAILED' });
    let signed = false;
    const onSignedTracked = async (h: string) => { signed = true; await onSigned?.(h); };
    try {
      const sig = await solNativeSend({ keypair: keys.solKeypair, rpc, network, to: toAddress, amount, onSigned: onSignedTracked });
      signerNoteRpc(network, rpc, true, false);
      return sig;
    } catch (e: any) {
      signerNoteRpc(network, rpc, false, signerIsRateLimit(e));
      if (!signed && (e?.code === 'BROADCAST_FAILED' || signerIsRateLimit(e))) {
        const fallback = signerNextRpc(network);
        if (fallback && fallback !== rpc) {
          try { const sig2 = await solNativeSend({ keypair: keys.solKeypair, rpc: fallback, network, to: toAddress, amount, onSigned: onSignedTracked }); signerNoteRpc(network, fallback, true, false); return sig2; }
          catch (e2: any) { signerNoteRpc(network, fallback, false, signerIsRateLimit(e2)); throw e2; }
        }
      }
      throw e;
    }
  }
  if (network === Network.XRP) {
    return xrpSend({ account: keys.address, privateKey: keys.xrpPrivateKey, to: toAddress, amount, onSigned });
  }
  if (network === Network.BITCOIN) {
    return btcNativeSend({ privateKey: keys.btcPrivateKey, toAddress, amount, onSigned });
  }
  if (network === Network.TRON) {
    return tronNativeSend({
      privateKey: keys.tronPrivateKey,
      fromAddress: keys.address,
      toAddress,
      amount,
      onSigned,
    });
  }
  if (network === Network.MONERO) {
    return xmrWalletSend({ to: toAddress, amount, onSigned });
  }
  throw Object.assign(new Error('Unsupported network: ' + network), { code: 'UNSUPPORTED' });
}
