import type { Wallet } from 'xrpl';
export interface XrpWalletParts { wallet: Wallet; publicKeyHex: string; privateKeyHex: string; classicAddress: string }
export function xrpWalletFromPrivateKey(privateKey: Buffer | Uint8Array, expectedAccount?: string): XrpWalletParts;
export function xrpSignPayment(wallet: Wallet, prepared: unknown): { tx_blob: string; hash: string };
