/**
 * HTTP client from API process → signer process.
 * When SIGNER_ENABLED=true the API never derives private keys.
 */
import { Network, AssetCode } from '@prisma/client';
import { env } from '../config/env.js';

export class SignerClientError extends Error {
  constructor(
    public code: string,
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = 'SignerClientError';
  }
}

function baseUrl(): string {
  const u = env.SIGNER_URL;
  if (!u) throw new SignerClientError('BROADCAST_FAILED', 'SIGNER_URL is not configured');
  return u.replace(/\/$/, '');
}

function token(): string {
  const t = env.SIGNER_SHARED_SECRET;
  if (!t || t.length < 32) throw new SignerClientError('UNAUTHORIZED', 'SIGNER_SHARED_SECRET missing or too short');
  return t;
}

async function signerFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const url = baseUrl() + path;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-Signer-Token': token(),
        ...(init?.headers || {}),
      },
    });
  } catch (e: any) {
    throw new SignerClientError('BROADCAST_FAILED', 'Signer unreachable: ' + String(e?.message || e));
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = (body as any)?.error;
    throw new SignerClientError(err?.code || 'BROADCAST_FAILED', err?.message || 'Signer HTTP ' + res.status, res.status);
  }
  return body as T;
}

export async function signerHealth(): Promise<{ status: string; networks: string[]; signerEnabled: boolean }> {
  const res = await fetch(baseUrl() + '/health');
  if (!res.ok) throw new SignerClientError('BROADCAST_FAILED', 'Signer health HTTP ' + res.status);
  return (await res.json()) as any;
}

export async function deriveAddressRemote(args: {
  userId: string;
  network: Network;
  asset: AssetCode;
  index?: number;
}): Promise<{ address: string; network: string; asset: string; index: number }> {
  return signerFetch('/v1/derive-address', {
    method: 'POST',
    body: JSON.stringify({
      userId: args.userId,
      network: args.network,
      asset: args.asset,
      index: args.index ?? 0,
    }),
  });
}

/** Hash recorded pre-broadcast for this correlationId (null if none/unreachable). Never matches by amount. */
export async function lookupBroadcastRemote(correlationId: string): Promise<{ correlationId: string; status: string; txHash: string | null } | null> {
  try {
    return await signerFetch('/v1/broadcasts/' + encodeURIComponent(correlationId), { method: 'GET' });
  } catch {
    return null;
  }
}

export async function signAndBroadcastRemote(args: {
  correlationId: string;
  fromUserId: string;
  network: Network;
  asset: AssetCode;
  amount: string;
  toAddress: string;
  fromIndex?: number;
}): Promise<{ txHash: string; network: string; correlationId: string }> {
  return signerFetch('/v1/sign-and-broadcast', {
    method: 'POST',
    body: JSON.stringify({
      correlationId: args.correlationId,
      fromUserId: args.fromUserId,
      network: args.network,
      asset: args.asset,
      amount: args.amount,
      toAddress: args.toAddress,
      fromIndex: args.fromIndex ?? 0,
    }),
  });
}
