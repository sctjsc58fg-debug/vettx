#!/usr/bin/env node
/**
 * Out-of-band approver for signer sends above the auto-approve threshold.
 * The approver key lives OUTSIDE the API and signer: a compromised API can
 * ask the signer for any send, but cannot forge an approval.
 *
 *   node scripts/signer-approve.mjs keygen [--key-id approver-1] [--out-private <file>]
 *       Generate an Ed25519 approver key pair. Prints the
 *       SIGNER_APPROVER_PUBLIC_KEYS value for the signer env (and the private
 *       key, or writes it with --out-private). Store the private key OFFLINE.
 *
 *   node scripts/signer-approve.mjs sign --correlation-id <id> --from-user-id <uid> \
 *       --network <NET> --asset <ASSET> --amount <amt> --to-address <addr> \
 *       [--from-index 0] [--ttl 300] [--nonce <s>] [--key-id approver-1] \
 *       --private-key-file <pem> [--authorize]
 *       Sign an approval for ONE exact pending send and print the approval
 *       JSON. With --authorize it also POSTs to the signer /v1/authorize-send
 *       (using SIGNER_URL / SIGNER_SHARED_SECRET / SIGNER_TLS_* from env, e.g.
 *       inside an ephemeral compose container) and prints the resulting
 *       authorizationId; the API's normal authorize call then reuses that
 *       pre-approved token for the exact same correlationId + payload.
 *
 * Notes:
 *   - The signed message matches the signer exactly:
 *     JSON.stringify({v:1, correlationId, fromUserId, network, asset, amount,
 *                    toAddress, fromIndex, issuedAt, expiresAt, nonce})
 *   - expiresAt - issuedAt must be <= SIGNER_APPROVAL_MAX_TTL_SEC (default 300).
 *   - The signer still enforces its own per-user/global daily caps and binds
 *     the approval to a real pending business record.
 */
import { generateKeyPairSync, createPrivateKey, sign as cryptoSign, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}
function die(msg) { console.error(msg); process.exit(1); }

const USAGE = `Usage:
  node scripts/signer-approve.mjs keygen [--key-id approver-1] [--out-private <file>]
  node scripts/signer-approve.mjs sign --correlation-id <id> --from-user-id <uid> --network <NET> --asset <ASSET> --amount <amt> --to-address <addr> --private-key-file <pem> [--from-index 0] [--key-id approver-1] [--ttl 300] [--nonce <s>] [--authorize]`;

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
if (!cmd || cmd === 'help' || args.help === true) {
  console.log(USAGE);
  process.exit(cmd ? 0 : 1);
}

if (cmd === 'keygen') {
  const keyId = String(args['key-id'] || 'approver-1');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  console.log('Public key for the signer env:');
  console.log("SIGNER_APPROVER_PUBLIC_KEYS='" + JSON.stringify({ [keyId]: pub }) + "'");
  const outFile = args['out-private'];
  if (typeof outFile === 'string' && outFile) {
    writeFileSync(outFile, privPem, { mode: 0o600 });
    try { chmodSync(outFile, 0o600); } catch {}
    console.log('\nPrivate key written to ' + outFile + ' (mode 0600).');
  } else {
    console.log('\nPrivate key (PKCS8 PEM) - store OFFLINE, never in the API or signer environment:');
    console.log(privPem);
  }
  console.log('\nWARNING: the approver private key must be held outside the API. Anyone holding it can approve large sends up to the signer daily caps.');
  process.exit(0);
}

if (cmd !== 'sign') die('Unknown command: ' + cmd + '\n' + USAGE);

for (const r of ['correlation-id', 'from-user-id', 'network', 'asset', 'amount', 'to-address', 'private-key-file']) {
  if (typeof args[r] !== 'string' || !args[r]) die('Missing --' + r + '\n' + USAGE);
}
let privateKey;
try { privateKey = createPrivateKey(readFileSync(String(args['private-key-file']), 'utf8')); } catch (e) { die('Cannot read private key: ' + e.message); }
if (privateKey.asymmetricKeyType !== 'ed25519') die('Approver private key must be Ed25519');

const keyId = String(args['key-id'] || 'approver-1');
const ttlRaw = args.ttl !== undefined ? Number(args.ttl) : 300;
const ttl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.floor(ttlRaw) : 300;
const fromIndexRaw = args['from-index'] !== undefined ? Number(args['from-index']) : 0;
if (!Number.isInteger(fromIndexRaw) || fromIndexRaw < 0) die('Invalid --from-index');
const now = Math.floor(Date.now() / 1000);
const issuedAt = now;
const expiresAt = now + ttl;
const nonce = typeof args.nonce === 'string' && args.nonce ? args.nonce : randomBytes(12).toString('hex');

const payload = {
  correlationId: String(args['correlation-id']),
  fromUserId: String(args['from-user-id']),
  network: String(args.network),
  asset: String(args.asset),
  amount: String(args.amount),
  toAddress: String(args['to-address']),
  fromIndex: fromIndexRaw,
};
const message = JSON.stringify({
  v: 1,
  correlationId: payload.correlationId,
  fromUserId: payload.fromUserId,
  network: payload.network,
  asset: payload.asset,
  amount: payload.amount,
  toAddress: payload.toAddress,
  fromIndex: payload.fromIndex,
  issuedAt,
  expiresAt,
  nonce,
});
const signature = cryptoSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64');
const result = { ...payload, approval: { keyId, signature, issuedAt, expiresAt, nonce } };
console.log(JSON.stringify(result, null, 2));

if (args.authorize !== true) process.exit(0);

function postAuthorize(body) {
  return new Promise((resolve, reject) => {
    const base = String(process.env.SIGNER_URL || '').replace(/\/$/, '');
    if (!base) return reject(new Error('SIGNER_URL is required for --authorize'));
    const token = String(process.env.SIGNER_SHARED_SECRET || '');
    if (token.length < 32) return reject(new Error('SIGNER_SHARED_SECRET (>=32 chars) is required for --authorize'));
    const data = JSON.stringify(body);
    const u = new URL(base + '/v1/authorize-send');
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Signer-Token': token };
    const onResponse = (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
        const status = res.statusCode || 0;
        if (status >= 200 && status < 300) resolve(parsed);
        else reject(new Error('Signer refused authorization (HTTP ' + status + '): ' + (parsed?.error?.code || '') + ' ' + (parsed?.error?.message || text)));
      });
    };
    const tlsEnabled = String(process.env.SIGNER_TLS_ENABLED || '').toLowerCase() === 'true';
    let req;
    if (tlsEnabled) {
      if (u.protocol !== 'https:') return reject(new Error('SIGNER_TLS_ENABLED=true requires an https:// SIGNER_URL'));
      const certFile = process.env.SIGNER_TLS_CLIENT_CERT_FILE || '';
      const keyFile = process.env.SIGNER_TLS_CLIENT_KEY_FILE || '';
      const caFile = process.env.SIGNER_TLS_CA_FILE || '';
      if (!certFile || !keyFile || !caFile) return reject(new Error('SIGNER_TLS_ENABLED=true requires SIGNER_TLS_CLIENT_CERT_FILE, SIGNER_TLS_CLIENT_KEY_FILE and SIGNER_TLS_CA_FILE'));
      req = https.request({
        hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'POST',
        servername: process.env.SIGNER_TLS_SERVER_NAME || undefined,
        cert: readFileSync(certFile), key: readFileSync(keyFile), ca: readFileSync(caFile),
        rejectUnauthorized: true, minVersion: 'TLSv1.2', headers, timeout: 30_000,
      }, onResponse);
    } else {
      req = http.request({
        hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST', headers, timeout: 30_000,
      }, onResponse);
    }
    req.on('timeout', () => req.destroy(new Error('Signer request timed out')));
    req.on('error', (e) => reject(e));
    req.write(data);
    req.end();
  });
}

try {
  const out = await postAuthorize(result);
  console.log('\nPre-approved at signer: authorizationId=' + out.authorizationId + ' expiresAt=' + out.expiresAt);
  console.log('The API can now complete this exact send (' + payload.correlationId + ') before the token expires.');
} catch (e) {
  die('Authorization failed: ' + String(e?.message || e));
}
