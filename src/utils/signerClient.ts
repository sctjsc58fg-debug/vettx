/**
 * HTTP client from API/worker process → signer process.
 * When SIGNER_ENABLED=true the API never derives private keys.
 * When SIGNER_TLS_ENABLED=true it speaks HTTPS with a client certificate
 * (mutual TLS): the signer requires a client cert signed by the shared CA.
 */
import https from 'node:https';
import { readFileSync, statSync } from 'node:fs';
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

export interface SignerApprovalInput {
  keyId: string;
  signature: string;
  issuedAt: number;
  expiresAt: number;
  nonce?: string;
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

let cachedAgent: https.Agent | null = null;
let cachedAgentFingerprint = '';

function clientAgent(): https.Agent {
  const certFile = env.SIGNER_TLS_CLIENT_CERT_FILE || '';
  const keyFile = env.SIGNER_TLS_CLIENT_KEY_FILE || '';
  const caFile = env.SIGNER_TLS_CA_FILE || '';
  if (!certFile || !keyFile || !caFile) {
    throw new SignerClientError('BROADCAST_FAILED', 'SIGNER_TLS_ENABLED=true requires SIGNER_TLS_CLIENT_CERT_FILE, SIGNER_TLS_CLIENT_KEY_FILE and SIGNER_TLS_CA_FILE');
  }
  let fingerprint: string;
  try {
    fingerprint = [certFile, keyFile, caFile]
      .map((f) => { const s = statSync(f); return f + ':' + s.mtimeMs + ':' + s.size; })
      .join('|');
  } catch (e: any) {
    throw new SignerClientError('BROADCAST_FAILED', 'Signer client TLS files missing or unreadable: ' + String(e?.message || e));
  }
  if (cachedAgent && fingerprint === cachedAgentFingerprint) return cachedAgent;
  try {
    cachedAgent = new https.Agent({
      cert: readFileSync(certFile),
      key: readFileSync(keyFile),
      ca: readFileSync(caFile),
      rejectUnauthorized: true,
      keepAlive: true,
      minVersion: 'TLSv1.2',
    });
    cachedAgentFingerprint = fingerprint;
    return cachedAgent;
  } catch (e: any) {
    throw new SignerClientError('BROADCAST_FAILED', 'Failed to load signer client TLS material: ' + String(e?.message || e));
  }
}

function mtlsRequest(url: string, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch { reject(new SignerClientError('BROADCAST_FAILED', 'Invalid SIGNER_URL')); return; }
    if (u.protocol !== 'https:') {
      reject(new SignerClientError('BROADCAST_FAILED', 'SIGNER_TLS_ENABLED=true requires an https:// SIGNER_URL'));
      return;
    }
    let agent: https.Agent;
    try { agent = clientAgent(); } catch (e) { reject(e); return; }
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      agent,
      servername: env.SIGNER_TLS_SERVER_NAME || undefined,
      headers: { ...headers, ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
      timeout: env.SIGNER_HTTP_TIMEOUT_MS,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('Signer request timed out')));
    req.on('error', (e: any) => reject(e));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function signerFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const url = baseUrl() + path;
  const method = String(init?.method || 'GET').toUpperCase();
  const bodyText = init?.body !== undefined && init?.body !== null ? String(init.body) : undefined;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Signer-Token': token(),
    ...((init?.headers as Record<string, string> | undefined) || {}),
  };
  let status: number;
  let text: string;
  try {
    if (env.SIGNER_TLS_ENABLED) {
      const r = await mtlsRequest(url, method, headers, bodyText);
      status = r.status;
      text = r.body;
    } else {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(env.SIGNER_HTTP_TIMEOUT_MS),
        method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
      status = res.status;
      text = await res.text();
    }
  } catch (e: any) {
    if (e instanceof SignerClientError) throw e;
    throw new SignerClientError('BROADCAST_FAILED', 'Signer unreachable: ' + String(e?.message || e));
  }
  let body: any = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  if (status < 200 || status >= 300) {
    const err = body?.error;
    throw new SignerClientError(err?.code || 'BROADCAST_FAILED', err?.message || 'Signer HTTP ' + status, status);
  }
  return body as T;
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

/**
 * Step 1: ask the signer to authorize this exact send. The signer checks the
 * pending business record, per-send ceiling, daily caps and (above the
 * auto-approve amount) an out-of-band Ed25519 approval, then returns a
 * short-lived single-use authorizationId.
 */
export async function authorizeSendRemote(args: {
  correlationId: string;
  fromUserId: string;
  network: Network;
  asset: AssetCode;
  amount: string;
  toAddress: string;
  fromIndex?: number;
  approval?: SignerApprovalInput;
}): Promise<{ authorizationId: string; expiresAt: string; correlationId: string }> {
  return signerFetch('/v1/authorize-send', {
    method: 'POST',
    body: JSON.stringify({
      correlationId: args.correlationId,
      fromUserId: args.fromUserId,
      network: args.network,
      asset: args.asset,
      amount: args.amount,
      toAddress: args.toAddress,
      fromIndex: args.fromIndex ?? 0,
      ...(args.approval ? { approval: args.approval } : {}),
    }),
  });
}

/** Step 2: consume the authorization + reserve daily spend and broadcast. */
export async function signAndBroadcastRemote(args: {
  correlationId: string;
  authorizationId: string;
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
      authorizationId: args.authorizationId,
      fromUserId: args.fromUserId,
      network: args.network,
      asset: args.asset,
      amount: args.amount,
      toAddress: args.toAddress,
      fromIndex: args.fromIndex ?? 0,
    }),
  });
}
