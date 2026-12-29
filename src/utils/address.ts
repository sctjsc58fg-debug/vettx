import { createHash, createHmac } from 'node:crypto';
import { Network, AssetCode } from '@prisma/client';
import { privateKeyToAddress } from 'viem/accounts';
import { getAddress, isAddress, keccak256 } from 'viem';
import { mnemonicToSeedSync, entropyToMnemonic, validateMnemonic } from 'bip39';
// @ts-ignore hdkey ships no types
import HDKeyPkg from 'hdkey';
const HDKey: any = (HDKeyPkg as any).HDKey ?? HDKeyPkg;
import * as secp from 'tiny-secp256k1';
import { Keypair } from '@solana/web3.js';

/**
 * HD derivation (BIP39). Mnemonic from WALLET_MNEMONIC, or deterministic from
 * WALLET_MASTER_SECRET (env-only, never DB, never logged).
 *
 * Paths (from per-user seed = HMAC-SHA512(bip39Seed, "p2p-user:"+userId)):
 *   EVM / BSC / Sepolia : m/44'/60'/0'/0/<idx>
 *   Bitcoin P2WPKH      : m/84'/<0=main|1=test>'/0'/0/<idx>
 *   XRP                 : m/44'/144'/0'/0/<idx>
 *   TRON                : same secp256k1 key as EVM path → base58check(0x41||keccak(pub)[12:])
 *   Solana              : Keypair.fromSeed(HMAC-SHA256(baseSeedHex+userId, "solana:"+idx)[0..32])
 *   Monero              : monero-wallet-rpc (no local key)
 *
 * Private keys are re-derived on demand inside the signer process only; never persisted.
 */

export function walletMnemonic(masterSecret: string, configured?: string): string {
  if (configured) {
    if (!validateMnemonic(configured.trim())) throw new Error('WALLET_MNEMONIC is not a valid BIP39 mnemonic');
    return configured.trim();
  }
  const entropy = createHash('sha256').update('hd-v2:' + masterSecret).digest();
  return entropyToMnemonic(entropy);
}
function bip39Seed(masterSecret: string, configured?: string): Buffer {
  return mnemonicToSeedSync(walletMnemonic(masterSecret, configured));
}
function hmacKey(secret: string, label: string): Buffer {
  return createHmac('sha256', secret).update(label).digest();
}

export interface DerivedKeys {
  evmPrivateKey: string; // 0x-hex
  btcPrivateKey: Buffer;
  xrpPrivateKey: Buffer;
  tronPrivateKey: Buffer; // 32-byte secp256k1 (same material as EVM path)
  solKeypair: Keypair;
  address: string;
}

const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function bech32Encode(hrp: string, prog: Buffer): string {
  const words: number[] = [];
  let acc = 0, bits = 0;
  for (const b of prog) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const hrpExp = Array.from(hrp).map((c) => BECH32.indexOf(c));
  const values = [...hrpExp, 0, ...words];
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if (((top >>> i) & 1) === 1) chk ^= GEN[i] as number;
  }
  chk ^= 1;
  const cs: number[] = [];
  for (let i = 0; i < 6; i++) cs.push((chk >>> (5 * (5 - i))) & 31);
  return hrp + '1' + [...words, ...cs].map((w) => BECH32.charAt(w)).join('');
}

function nodeSha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}
function nodeRipemd160(buf: Buffer): Buffer {
  return createHash('ripemd160').update(buf).digest();
}

export function p2wpkhAddress(pubkeyCompressed: Buffer, hrp: string): string {
  const h160 = nodeRipemd160(nodeSha256(pubkeyCompressed));
  return bech32Encode(hrp, h160);
}

function base58Encode(bytes: Buffer, alphabet: string): string {
  const hex = bytes.toString('hex');
  let n = hex ? BigInt('0x' + hex) : 0n;
  let out = '';
  while (n > 0n) {
    out = alphabet[Number(n % 58n)] + out;
    n /= 58n;
  }
  let zeros = 0;
  for (const b of bytes) {
    if (b === 0) zeros++;
    else break;
  }
  return alphabet.charAt(0).repeat(zeros) + out;
}

export function solanaAddressFromSeed(seed32: Buffer): string {
  return Keypair.fromSeed(seed32).publicKey.toBase58();
}

const XRP_B58 = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';
export function xrpAddressFromPubkey(pubkeyCompressed: Buffer): string {
  const accountId = nodeRipemd160(nodeSha256(pubkeyCompressed));
  const payload = Buffer.concat([Buffer.from([0x00]), accountId]);
  const c1 = nodeSha256(payload);
  const c2 = nodeSha256(c1);
  return base58Encode(Buffer.concat([payload, c2.subarray(0, 4)]), XRP_B58);
}

const TRON_B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** TRON address from 32-byte secp256k1 private key (same HD path as EVM). */
export function tronAddressFromPrivateKey(privKey32: Buffer): string {
  const pub = secp.pointFromScalar(privKey32, false) as Uint8Array;
  if (!pub || pub.length !== 65) throw new Error('TRON pubkey derivation failed');
  const hashHex = keccak256(new Uint8Array(pub.subarray(1)));
  const hash = Buffer.from(hashHex.slice(2), 'hex');
  const payload = Buffer.concat([Buffer.from([0x41]), hash.subarray(12)]);
  const c1 = nodeSha256(payload);
  const c2 = nodeSha256(c1);
  return base58Encode(Buffer.concat([payload, c2.subarray(0, 4)]), TRON_B58);
}

export function deriveKeys(
  masterSecret: string,
  configuredMnemonic: string | undefined,
  userId: string,
  network: Network,
  asset: AssetCode,
  index: number,
  btcHrp = 'tb',
): DerivedKeys {
  const baseSeed = bip39Seed(masterSecret, configuredMnemonic);
  const userSeed = createHmac('sha512', baseSeed).update('p2p-user:' + userId).digest();
  const master = HDKey.fromMasterSeed(userSeed);
  const coinBtc = btcHrp === 'bc' ? 0 : 1;

  const evmNode = master.derive("m/44'/60'/0'/0/" + index);
  const evmPkBuf = Buffer.from(evmNode.privateKey as Buffer);
  const evmPrivateKey = '0x' + evmPkBuf.toString('hex');

  const btcNode = master.derive("m/84'/" + coinBtc + "'/0'/0/" + index);
  const btcPrivateKey = Buffer.from(btcNode.privateKey as Buffer);

  const xrpNode = master.derive("m/44'/144'/0'/0/" + index);
  const xrpPrivateKey = Buffer.from(xrpNode.privateKey as Buffer);

  const tronPrivateKey = Buffer.from(evmPkBuf);

  const solSeed = hmacKey(baseSeed.toString('hex') + userId, 'solana:' + String(index)).subarray(0, 32);
  const solKeypair = Keypair.fromSeed(Buffer.from(solSeed));

  let address = '';
  switch (network) {
    case Network.BITCOIN:
      address = p2wpkhAddress(Buffer.from(secp.pointFromScalar(btcPrivateKey, true) as Uint8Array), btcHrp);
      break;
    case Network.SOLANA:
    case Network.SOLANA_DEVNET:
      address = solKeypair.publicKey.toBase58();
      break;
    case Network.XRP:
      address = xrpAddressFromPubkey(Buffer.from(secp.pointFromScalar(xrpPrivateKey, true) as Uint8Array));
      break;
    case Network.TRON:
      address = tronAddressFromPrivateKey(tronPrivateKey);
      break;
    case Network.MONERO:
      address = 'XMR_DERIVE_VIA_WALLET_RPC:' + createHash('sha256').update(userId + ':' + index).digest('hex').slice(0, 16);
      break;
    default:
      address = privateKeyToAddress(evmPrivateKey as `0x${string}`);
      break;
  }
  void asset;
  return { evmPrivateKey, btcPrivateKey, xrpPrivateKey, tronPrivateKey, solKeypair, address };
}

export function deriveRealAddress(
  masterSecret: string,
  userId: string,
  network: Network,
  asset: AssetCode,
  index: number,
  btcHrp = 'tb',
  configuredMnemonic?: string,
): string {
  return deriveKeys(masterSecret, configuredMnemonic, userId, network, asset, index, btcHrp).address;
}

export function isValidEvmAddress(address: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  return isAddress(address);
}
export function normalizeEvmAddress(address: string): string {
  if (!isValidEvmAddress(address)) throw new Error('Invalid EVM address or EIP-55 checksum');
  return getAddress(address);
}
export function isValidAddressForNetwork(network: Network, address: string): boolean {
  if (network === Network.SEPOLIA || network === Network.ETHEREUM || network === Network.BSC) {
    return isValidEvmAddress(address);
  }
  if (network === Network.TRON) return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
  if (network === Network.BITCOIN) return /^(bc1|tb1|bcrt1)[a-z0-9]{20,80}$/i.test(address);
  if (network === Network.SOLANA || network === Network.SOLANA_DEVNET) return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  if (network === Network.XRP) return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address);
  if (network === Network.MONERO) return /^[48][0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/i.test(address) || address.length >= 95;
  return address.length >= 4;
}
