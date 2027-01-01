// Live regression (runs in the dev image with tsx inside the compose network):
//   Pool deposits stopped being recognized once 100 open pool intents existed
//   per network/asset (matcher loaded only the OLDEST 100; pool intents never
//   expired).
// Checks against a real api + db + stub TRON:
//   1. With 105 OLDER open POOL intents from an attacker, a fresh honest pool
//      deposit is still recognized by escrow.handleScanTransfer (pre-fix the
//      honest intent fell outside the oldest-100 window and was refused).
//   2. reconcileStuck() flips a PENDING intent past expiresAt to EXPIRED.
//   3. One account cannot hoard intents: the attacker's next pool intent
//      request is rejected once they hold >= MAX_OPEN_POOL_INTENTS_PER_USER
//      unexpired open intents.
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { PrismaClient, Prisma } from '@prisma/client';
import { EscrowService } from '../src/services/escrow.service.js';
import { MAX_OPEN_POOL_INTENTS_PER_USER } from '../src/services/pool.service.js';

const API = process.env.API_URL || 'http://api:3000';
const prisma = new PrismaClient({ log: ['error'] });
const escrow = new EscrowService();
let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) console.log('PASS: ' + name);
  else { failed++; console.log('FAIL: ' + name + (detail ? ' :: ' + String(detail).slice(0, 400) : '')); }
}
async function req(method: string, path: string, token: string | null, body?: unknown) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* non-json */ }
    if (res.status === 429 && attempt < 12) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(65_000, retryAfter * 1000) : 7_000;
      await new Promise((ok) => setTimeout(ok, waitMs));
      continue;
    }
    return { status: res.status, json, text };
  }
}
async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(API + '/health'); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error('api never became healthy');
}
async function register(prefix: string) {
  const email = prefix + Date.now() + Math.floor(Math.random() * 1e6) + '@example.com';
  const password = 'Str0ngPassw0rd!';
  const r = await req('POST', '/api/auth/register', null, { email, password });
  let token = r.json?.data?.accessToken ?? r.json?.accessToken;
  const created = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (created && !token) {
    await prisma.user.update({ where: { id: created.id }, data: { emailVerifiedAt: new Date() } });
    const l = await req('POST', '/api/auth/login', null, { email, password });
    token = l.json?.data?.accessToken ?? l.json?.accessToken;
  }
  if (!created?.id || !token) throw new Error('register failed: ' + r.status + ' ' + r.text.slice(0, 300));
  return { id: created.id, token, email };
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function randBase58(n: number) {
  let s = ''; for (let i = 0; i < n; i++) s += B58[Math.floor(Math.random() * B58.length)]; return s;
}
async function writeTronTx(sig: string, owner: string, to: string, sun: number) {
  const tx = { result: { txID: sig, raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: owner, to_address: to, amount: Number(sun) } } }], blockNumber: 100 }, ret: [{ contractRet: 'SUCCESS' }] } };
  const info = { result: { id: sig, blockNumber: 100, contractRet: 'SUCCESS', receipt: { result: 'SUCCESS' } } };
  await writeFile('/tron-data/tx_' + sig + '.json', JSON.stringify(tx));
  await writeFile('/tron-data/info_' + sig + '.json', JSON.stringify(info));
}
try {
  await waitHealth();
  const attacker = await register('flood-atk');
  const honest = await register('flood-hon');

  // Honest intent first (so we know the exact tagged amount + pool address).
  let r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', honest.token, { network: 'TRON', asset: 'TRX', denomination: '10' });
  const d = r.json?.data;
  check('honest pool intent created', r.status === 201 && !!d?.poolAddress && !!d?.exactAmount && !!d?.intentId, r.status + ' ' + r.text.slice(0, 300));
  const poolAddress = String(d.poolAddress);
  const exactAmount = String(d.exactAmount);
  const honestIntentId = String(d.intentId);

  // Attacker floods 105 OLDER open POOL intents on the same network/asset.
  const now = Date.now();
  const decoys = [];
  for (let i = 0; i < 105; i++) {
    decoys.push({
      userId: attacker.id,
      depositAddressId: null,
      network: 'TRON' as const,
      asset: 'TRX' as const,
      kind: 'POOL' as const,
      denomination: new Prisma.Decimal('10'),
      // Distinct tagged amounts inside the 10 TRX tag window, not colliding with the honest tag.
      expectedAmount: new Prisma.Decimal((10 + (100000 + i) / 1e6).toFixed(6)),
      status: 'PENDING' as const,
      requiredConfirmations: 3,
      createdAt: new Date(now - (200 - i) * 60_000),
      expiresAt: new Date(now + 3600_000),
    });
  }
  await prisma.depositIntent.createMany({ data: decoys });
  const openAttacker = await prisma.depositIntent.count({ where: { userId: attacker.id, network: 'TRON', asset: 'TRX', kind: 'POOL', status: { in: ['PENDING', 'CONFIRMING'] } } });
  check('attacker holds 105 older open pool intents', openAttacker === 105, String(openAttacker));

  // Honest external transfer paying the honest intent's exact tagged amount.
  const sig = randomBytes(32).toString('hex');
  const external = 'T' + randBase58(33);
  const sun = Math.round(Number(exactAmount) * 1e6);
  await writeTronTx(sig, external, poolAddress, sun);
  let scanError = '';
  try {
    await escrow.handleScanTransfer({ txHash: sig, network: 'TRON', asset: 'TRX', toAddress: poolAddress });
  } catch (err) {
    scanError = err instanceof Error ? err.message : String(err);
  }
  const honestIntent = await prisma.depositIntent.findUnique({ where: { id: honestIntentId }, select: { status: true, txHash: true } });
  const honestNote = await prisma.poolNote.findFirst({ where: { userId: honest.id, network: 'TRON', asset: 'TRX' }, select: { id: true } });
  check('honest pool deposit still recognized with >100 older open intents', !scanError && honestIntent?.status === 'CREDITED' && !!honestNote, 'err=' + scanError + ' intent=' + JSON.stringify(honestIntent) + ' note=' + JSON.stringify(honestNote));

  // Cap: attacker already holds far more than the cap -> new pool intent refused.
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', attacker.token, { network: 'TRON', asset: 'TRX', denomination: '10' });
  check('attacker over the open-intent cap is refused (409)', r.status === 409, r.status + ' ' + r.text.slice(0, 200));
  check('cap is bounded (' + MAX_OPEN_POOL_INTENTS_PER_USER + ' open per user/network/asset)', MAX_OPEN_POOL_INTENTS_PER_USER > 0 && MAX_OPEN_POOL_INTENTS_PER_USER <= 20);

  // Expiry sweep: a PENDING intent past expiresAt becomes EXPIRED in reconcileStuck().
  const stale = await prisma.depositIntent.create({
    data: {
      userId: attacker.id, network: 'MONERO', asset: 'XMR', kind: 'POOL',
      denomination: new Prisma.Decimal('1'), expectedAmount: new Prisma.Decimal('1.000001'),
      status: 'PENDING', requiredConfirmations: 10,
      expiresAt: new Date(Date.now() - 60_000),
      createdAt: new Date(Date.now() - 120_000),
    }, select: { id: true },
  });
  await escrow.reconcileStuck();
  const staleAfter = await prisma.depositIntent.findUnique({ where: { id: stale.id }, select: { status: true } });
  const decoyAfter = await prisma.depositIntent.findFirst({ where: { userId: attacker.id, network: 'TRON', asset: 'TRX', kind: 'POOL' }, select: { status: true } });
  check('expired PENDING intent becomes EXPIRED in reconcileStuck', staleAfter?.status === 'EXPIRED', JSON.stringify(staleAfter));
  check('unexpired open pool intents are untouched by the expiry sweep', decoyAfter?.status === 'PENDING', JSON.stringify(decoyAfter));
} catch (err) {
  failed++;
  console.log('ERROR: ' + (err instanceof Error ? err.stack || err.message : String(err)));
} finally {
  await prisma.$disconnect();
}
console.log(failed ? 'POOL INTENT FLOOD CHECKS FAILED' : 'ALL POOL INTENT FLOOD CHECKS PASSED');
process.exit(failed ? 1 : 0);
