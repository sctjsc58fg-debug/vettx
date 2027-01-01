/**
 * API-side signing facade.
 * SIGNER_ENABLED=true → all broadcasts go to the signer process over HTTP.
 * API process does not hold private keys for signing in that mode.
 */
import { Network, AssetCode } from '@prisma/client';
import { env } from '../config/env.js';
import { deriveRealAddress, isValidAddressForNetwork } from './address.js';
import { authorizeSendRemote, signAndBroadcastRemote, SignerClientError, type SignerApprovalInput } from './signerClient.js';

export interface SendArgs {
  userId?: string;
  fromUserId?: string;
  network: Network;
  asset: AssetCode;
  amount: string;
  toAddress: string;
  fromIndex?: number;
  /** Required: stable idempotency key for the send. Retries MUST reuse it. */
  correlationId: string;
  /**
   * Optional out-of-band Ed25519 approval for sends above the signer's
   * auto-approve threshold. Normally NOT supplied by the API: the approver
   * script authorizes the send directly at the signer and the API's authorize
   * call reuses that pre-approved token. Passed through only for tools/tests.
   */
  approval?: SignerApprovalInput;
}

const NATIVE: Partial<Record<Network, AssetCode[]>> = {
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


/** Sync path: only when API still has WALLET_MASTER_SECRET (public derive). */
export function hotAddressForUser(userId: string, network: Network, asset: AssetCode, index = 0): string {
  if (!env.WALLET_MASTER_SECRET) {
    throw new Error('hotAddressForUser requires WALLET_MASTER_SECRET on API, or use hotAddressForUserAsync');
  }
  const hrp = env.BTC_NETWORK === 'mainnet' ? 'bc' : env.BTC_NETWORK === 'regtest' ? 'bcrt' : 'tb';
  return deriveRealAddress(env.WALLET_MASTER_SECRET, userId, network, asset, index, hrp, env.WALLET_MNEMONIC);
}

export async function sendFromUserWallet(args: SendArgs): Promise<string> {
  if (!env.SIGNER_ENABLED) {
    throw new Error('On-chain signing is disabled; set SIGNER_ENABLED=true and run the signer process (npm run signer)');
  }
  if (!env.SIGNER_URL || !env.SIGNER_SHARED_SECRET) {
    throw new Error('SIGNER_URL and SIGNER_SHARED_SECRET required when SIGNER_ENABLED=true');
  }
  if (!isValidAddressForNetwork(args.network, args.toAddress)) {
    throw new Error('Invalid destination address for ' + args.network);
  }
  const userId = args.fromUserId ?? args.userId;
  if (!userId) throw new Error('sendFromUserWallet requires fromUserId');

  const allowed = NATIVE[args.network] ?? [];
  if (allowed.length && !allowed.includes(args.asset)) {
    throw new SignerClientError('UNSUPPORTED', `Only native currency is supported for ${args.network}; got ${args.asset}`);
  }

  // No wall-clock fallback: a fresh id per attempt would defeat signer
  // idempotency and double-pay on retry. Callers must supply a stable key
  // derived from the ledger intent (withdrawal id, order id, payout id...).
  const correlationId = args.correlationId;
  if (!correlationId) throw new Error('sendFromUserWallet requires a stable correlationId');
  try {
    // Two-step authorization: the signer independently checks the pending
    // business record, per-send/daily caps and approval threshold, and issues
    // a short-lived single-use token bound to this exact payload. Broadcast
    // refuses to sign without consuming a valid token.
    const authorization = await authorizeSendRemote({
      correlationId,
      fromUserId: userId,
      network: args.network,
      asset: args.asset,
      amount: args.amount,
      toAddress: args.toAddress,
      fromIndex: args.fromIndex ?? 0,
      ...(args.approval ? { approval: args.approval } : {}),
    });
    if (!authorization?.authorizationId) {
      throw new SignerClientError('AUTHORIZATION_REQUIRED', 'Signer did not issue a transaction authorization');
    }
    const result = await signAndBroadcastRemote({
      correlationId,
      authorizationId: authorization.authorizationId,
      fromUserId: userId,
      network: args.network,
      asset: args.asset,
      amount: args.amount,
      toAddress: args.toAddress,
      fromIndex: args.fromIndex ?? 0,
    });
    if (!result.txHash || String(result.txHash).startsWith('mock_')) {
      throw new Error('Signer did not return a real on-chain txHash');
    }
    return result.txHash;
  } catch (e: any) {
    if (e instanceof SignerClientError) throw e;
    throw new Error('Signer call failed: ' + String(e?.message || e));
  }
}

