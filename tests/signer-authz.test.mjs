// Signer-side transaction authorization, daily spend limits, approval
// signatures and mTLS between API/worker and signer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const server = read('src/signer/server.ts');
const authz = read('src/signer/authorization.ts');
const idem = read('src/signer/idempotency.ts');
const client = read('src/utils/signerClient.ts');
const facade = read('src/utils/signer.ts');
const wallet = read('src/services/wallet.service.ts');
const discovery = read('src/services/discovery.ts');
const envTs = read('src/config/env.ts');
const compose = read('docker-compose.yml');
const dockerfile = read('Dockerfile');

test('signer requires a single-use authorization token and reserves daily spend before signing', () => {
  assert.ok(server.includes('authorizationId: z.string().min(1)'));
  assert.ok(server.includes("app.post('/v1/authorize-send'"));
  assert.ok(server.includes('createAuthorization('));
  const signIdx = server.indexOf("app.post('/v1/sign-and-broadcast'");
  const consumeIdx = server.indexOf('consumeAuthorizationAndReserve(');
  const deriveIdx = server.indexOf('deriveKeys(MASTER, MNEMONIC, body.fromUserId', signIdx);
  assert.ok(signIdx > 0 && consumeIdx > signIdx, 'consume happens inside sign-and-broadcast');
  assert.ok(deriveIdx > consumeIdx, 'spend is reserved before keys are derived/signed');
  assert.ok(server.includes('releaseDailySpend('), 'definite failures refund the reservation');
  assert.ok(server.includes('if (definite && reservation)'), 'only definite pre-broadcast failures refund');
});

test('authorization module binds sends to real records, caps and approvals', () => {
  for (const prefix of ["'withdrawal_'", "'order_release_'", "'order_fee_'", "'pool_sweep_'", "'pool_'"]) {
    assert.ok(authz.includes(prefix), 'record binding for ' + prefix);
  }
  assert.ok(authz.includes("deny('unrecognized correlationId')"));
  assert.ok(authz.includes("fail('TX_NOT_AUTHORIZED'"));
  assert.ok(authz.includes("fail('APPROVAL_REQUIRED'"));
  assert.ok(authz.includes("fail('DAILY_LIMIT_EXCEEDED'"));
  assert.ok(authz.includes("fail('AUTHORIZATION_USED'"));
  assert.ok(authz.includes("fail('AUTHORIZATION_PAYLOAD_MISMATCH'"));
  assert.ok(authz.includes("fail('AUTHORIZATION_EXPIRED'"));
  // fail closed: unknown/invalid limit env -> 0 (nothing approved / spendable)
  assert.ok(authz.includes('return 0n; // fail closed'));
  assert.ok(authz.includes('gLimit <= 0n || gSpent + amountBig > gLimit'));
  assert.ok(authz.includes('uLimit <= 0n || uSpent + amountBig > uLimit'));
  // daily spend reserved atomically with token consumption
  assert.ok(authz.includes('TransactionIsolationLevel.Serializable'));
  assert.ok(authz.includes('consumeAuthorizationAndReserve'));
  assert.ok(authz.includes('verifySendRecord(p, correlationId)'), 'record is re-verified at consumption');
  assert.ok(authz.includes('checkDailyLimits(p, new Date(), correlationId)'), 'fail-fast pre-check at authorize (correlation-scoped)');
  // daily spend table scopes
  assert.ok(authz.includes("'global:' + asset + ':' + day"));
  assert.ok(authz.includes("'user:' + asset + ':' + day + ':' + userId"));
});

test('approval signature is Ed25519 over the exact send payload', () => {
  assert.ok(authz.includes('cryptoVerify(null'));
  assert.ok(authz.includes("asymmetricKeyType !== 'ed25519'"));
  assert.ok(authz.includes('SIGNER_APPROVER_PUBLIC_KEYS'));
  const msgBlock = authz.slice(authz.indexOf('export function approvalMessage'), authz.indexOf('function loadApproverKeys'));
  for (const field of ['v: 1', 'correlationId', 'fromUserId', 'network', 'asset', 'amount', 'toAddress', 'fromIndex', 'issuedAt', 'expiresAt', 'nonce']) {
    assert.ok(msgBlock.includes(field), 'approval message binds ' + field);
  }
  assert.ok(authz.includes('SIGNER_APPROVAL_MAX_TTL_SEC'));
  assert.ok(authz.includes("fail('APPROVAL_EXPIRED'"));
  assert.ok(authz.includes("fail('APPROVAL_INVALID'"));
  // startup validation of approver keys
  assert.ok(authz.includes('validateApproverKeysConfig'));
  assert.ok(server.includes('validateApproverKeysConfig(process.env)'));
  // replay of a completed send does not get blocked by caps
  assert.ok(authz.includes("existing.status === 'COMPLETED'"));
});

test('new authorization codes are definite no-broadcast everywhere', () => {
  const codes = ['TX_NOT_AUTHORIZED', 'APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'APPROVAL_EXPIRED', 'DAILY_LIMIT_EXCEEDED', 'AUTHORIZATION_REQUIRED', 'AUTHORIZATION_USED', 'AUTHORIZATION_EXPIRED', 'AUTHORIZATION_PAYLOAD_MISMATCH'];
  const idemBlock = idem.slice(idem.indexOf('export const DEFINITE_NO_BROADCAST_CODES'), idem.indexOf('export function isDefiniteNoBroadcastCode'));
  const shared = read('src/utils/definiteNoBroadcast.ts');
  const sharedBlock = shared.slice(shared.indexOf('export const DEFINITE_NO_BROADCAST_CODES'), shared.indexOf('export function isDefiniteNoBroadcastError'));
  for (const c of codes) {
    assert.ok(idemBlock.includes("'" + c + "'"), 'signer definite codes include ' + c);
    assert.ok(sharedBlock.includes("'" + c + "'"), 'shared API definite codes include ' + c);
  }
  // Signer keeps its own independent list; the API delegates to the shared pure helper.
  assert.ok(!idem.includes('utils/definiteNoBroadcast'), 'signer does not depend on API helper');
  assert.ok(wallet.includes('isDefiniteNoBroadcastError(err)'), 'wallet delegates to shared helper');
  assert.ok(discovery.includes('isDefiniteNoBroadcastError(err)'), 'discovery delegates to shared helper');
});

test('approval is re-verified at consumption and the signer owns its tables/credentials', () => {
  // Consumption re-verifies the persisted Ed25519 proof instead of trusting approvalKeyId.
  const consume = authz.slice(authz.indexOf('export async function consumeAuthorizationAndReserve'), authz.indexOf('export async function releaseDailySpend'));
  assert.ok(consume.includes('verifyStoredApproval('), 'approval proof re-verified at consumption');
  assert.ok(consume.indexOf('verifyStoredApproval(') < consume.indexOf('updateMany('), 'verification happens before the token is consumed');
  assert.ok(authz.includes('approvalSignature') && authz.includes('approvalIssuedAt') && authz.includes('approvalExpiresAt') && authz.includes('approvalNonce'));
  assert.ok(authz.includes('no verifiable approval proof'));
  // signer DB clients: own credentials for signer tables, separate business read client
  const db = read('src/signer/db.ts');
  assert.ok(db.includes('SIGNER_DATABASE_URL'));
  assert.ok(authz.includes("from './db.js'"));
  assert.ok(authz.includes('signerDb as prisma'));
  assert.ok(authz.includes('businessDb.withdrawal.findUnique'));
  assert.ok(idem.includes("from './db.js'"));
  // compose: one-shot admin db-migrate service + least-privilege roles
  assert.ok(compose.includes('db-migrate:'));
  assert.ok(compose.includes('APP_DB_USER'));
  assert.ok(compose.includes('SIGNER_DB_USER'));
  assert.ok(compose.includes('SIGNER_DATABASE_URL'));
  assert.ok(compose.includes('DB_MIGRATION_MODE: skip'));
  const apiBlock = compose.slice(compose.indexOf('\n  api:'), compose.indexOf('\n  signer-cert-init:'));
  assert.ok(apiBlock.includes('APP_DB_USER'));
  assert.ok(!apiBlock.includes('POSTGRES_USER'), 'api never gets admin DB creds');
  const signerBlock = compose.slice(compose.indexOf('\n  signer:'), compose.indexOf('\n  worker:'));
  assert.ok(signerBlock.includes('SIGNER_DB_USER'));
  assert.ok(!signerBlock.includes('POSTGRES_USER'), 'signer never gets admin DB creds');
  const migrateBlock = compose.slice(compose.indexOf('\n  db-migrate:'), compose.indexOf('\n  redis:'));
  assert.ok(migrateBlock.includes('POSTGRES_PASSWORD'));
  assert.ok(migrateBlock.includes('DB_MIGRATION_MODE: migrate'));
  // role bootstrap revokes signer-table access from the API role
  const bootstrap = read('scripts/db-bootstrap.mjs');
  for (const t of ["'SignerAuthorization'", "'SignerDailySpend'", "'SignerBroadcast'"]) assert.ok(bootstrap.includes(t), 'bootstrap covers ' + t);
  assert.ok(bootstrap.includes('REVOKE ALL ON TABLE'));
  assert.ok(bootstrap.includes('NOSUPERUSER'));
  const entrypoint = read('scripts/docker-entrypoint.sh');
  assert.ok(entrypoint.includes('DB_MIGRATION_MODE'));
  assert.ok(entrypoint.includes('db-bootstrap.mjs'));
  // schema carries the persisted approval proof
  const schema = read('prisma/schema.prisma');
  for (const f of ['approvalSignature', 'approvalIssuedAt', 'approvalExpiresAt', 'approvalNonce']) assert.ok(schema.includes(f), 'schema stores ' + f);
});

test('signer mTLS: https listener requires a client cert, startup fails closed', () => {
  assert.ok(server.includes("process.env.SIGNER_TLS_ENABLED"));
  assert.ok(server.includes('requestCert: TLS_CLIENT_CERT_REQUIRED'));
  assert.ok(server.includes('rejectUnauthorized: TLS_CLIENT_CERT_REQUIRED'));
  assert.ok(server.includes('https: tlsOptions'));
  assert.ok(server.includes("SIGNER_TLS_ENABLED=true requires "));
  assert.ok(server.includes('existsSync(file)'));
  // API/worker client uses https with client cert/key/ca
  assert.ok(client.includes("import https from 'node:https'"));
  assert.ok(client.includes('cert: readFileSync(certFile)'));
  assert.ok(client.includes('key: readFileSync(keyFile)'));
  assert.ok(client.includes('ca: readFileSync(caFile)'));
  assert.ok(client.includes('rejectUnauthorized: true'));
  assert.ok(client.includes('SIGNER_TLS_SERVER_NAME'));
  assert.ok(client.includes('SIGNER_TLS_ENABLED'));
  // api facade goes through authorize then broadcast with the token
  const authCall = facade.indexOf('authorizeSendRemote(');
  const broadcastCall = facade.indexOf('signAndBroadcastRemote(', authCall);
  assert.ok(authCall > 0 && broadcastCall > authCall);
  assert.ok(facade.includes('authorizationId: authorization.authorizationId'));
  // env schema validates TLS config
  assert.ok(envTs.includes('SIGNER_TLS_CLIENT_CERT_FILE'));
  assert.ok(envTs.includes('SIGNER_TLS_ENABLED'));
  assert.ok(envTs.includes('SIGNER_URL must use https:// when SIGNER_TLS_ENABLED=true'));
});

test('compose provisions mTLS certs and signer policy env', () => {
  assert.ok(compose.includes('signer-cert-init:'));
  assert.ok(compose.includes('/usr/local/bin/signer-cert-init.sh'));
  assert.ok(compose.includes('SIGNER_URL: ${SIGNER_URL:-https://signer:8081}'));
  assert.ok(!compose.includes('SIGNER_URL:-http://signer:8081'), 'no plaintext signer URL default left');
  assert.ok(compose.includes('SIGNER_TLS_ENABLED: ${SIGNER_TLS_ENABLED:-true}'));
  // separate volumes: server key only on signer, client cert only on api/worker
  assert.ok(compose.includes('signer_server_tls:/tls/server:ro'));
  assert.ok(compose.includes('signer_client_tls:/tls/client:ro'));
  assert.ok(!compose.includes('signer_server_tls:/tls/server:ro\n      - signer_client_tls'));
  // cert-init blocks service start
  const certDeps = compose.split('signer-cert-init:').length - 1;
  assert.ok(certDeps >= 4, 'cert-init service + depends_on in api, worker, signer');
  assert.ok(compose.includes('condition: service_completed_successfully'));
  // signer policy env
  assert.ok(compose.includes('SIGNER_APPROVER_PUBLIC_KEYS'));
  assert.ok(compose.includes('SIGNER_DAILY_MAX_BTC'));
  assert.ok(compose.includes('SIGNER_DAILY_USER_MAX_ETH'));
  assert.ok(compose.includes('SIGNER_AUTO_APPROVE_SOL'));
  assert.ok(compose.includes('SIGNER_AUTH_TTL_SEC'));
  assert.ok(compose.includes('SIGNER_APPROVAL_MAX_TTL_SEC'));
  // signer needs the platform fee map to verify order_fee_* sends
  const signerBlock = compose.slice(compose.indexOf('\n  signer:'), compose.indexOf('\n  worker:'));
  assert.ok(signerBlock.includes('PLATFORM_FEE_ADDRESSES_JSON'));
  assert.ok(signerBlock.includes('SIGNER_TLS_CERT_FILE: /tls/server/server.crt'));
  assert.ok(!signerBlock.includes('SIGNER_TLS_CLIENT_KEY_FILE'), 'signer never receives the client key');
  // image includes the bootstrap script + openssl
  assert.ok(dockerfile.includes('COPY scripts/signer-cert-init.sh /usr/local/bin/signer-cert-init.sh'));
  assert.ok(dockerfile.includes('openssl'));
  assert.ok(existsSync(new URL('../scripts/signer-cert-init.sh', import.meta.url)));
});

test('operator approver tooling exists with keygen/sign and prepare env docs', () => {
  assert.ok(existsSync(new URL('../scripts/signer-approve.mjs', import.meta.url)));
  const approve = read('scripts/signer-approve.mjs');
  assert.ok(approve.includes("cmd === 'keygen'"));
  assert.ok(approve.includes("cmd !== 'sign'"));
  assert.ok(approve.includes("generateKeyPairSync('ed25519')"));
  assert.ok(approve.includes("asymmetricKeyType !== 'ed25519'"));
  assert.ok(approve.includes('/v1/authorize-send'));
  for (const field of ['v: 1', 'correlationId', 'fromUserId', 'network', 'asset', 'amount', 'toAddress', 'fromIndex', 'issuedAt', 'expiresAt', 'nonce']) {
    assert.ok(approve.includes(field), 'approver signs field ' + field);
  }
  const cert = read('scripts/signer-cert-init.sh');
  assert.ok(cert.includes('openssl genpkey'));
  assert.ok(cert.includes('basicConstraints=critical,CA:TRUE'));
  assert.ok(cert.includes('subjectAltName=DNS:signer,DNS:localhost,IP:127.0.0.1'));
  assert.ok(cert.includes('extendedKeyUsage=serverAuth'));
  assert.ok(cert.includes('extendedKeyUsage=clientAuth'));
  assert.ok(cert.includes('SIGNER_TLS_FORCE_REGENERATE'));
  assert.ok(cert.includes('existing mTLS material found'));
});
