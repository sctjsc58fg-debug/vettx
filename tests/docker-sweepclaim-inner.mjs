// End-to-end regression (runs INSIDE the compose network, dev image):
//   Anyone can claim other users' pool sweeps as their own deposit
//   (claimDepositByTxHash -> creditTopUp pool-intent fallback).
//
// Verifies on live Dockerized api + worker + signer against stub TRON and
// Solana RPCs:
//   1. a tx sent FROM a platform deposit address is refused even when the
//      amount equals the attacker's tagged pool ask;
//   2. a tx recorded in SignerBroadcast is refused even from an external
//      sender with the exact tagged amount;
//   3. a POOL intent whose tagged amount does not match no longer falls back
//      to the attacker's TOPUP intent (no balance credit, no note);
//   4. honest pool deposits and top-ups still credit;
//   5. one uniqueness key per on-chain transfer (duplicate pool claim is a
//      no-op).
import { randomBytes, randomInt } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';

const API = process.env.API_URL || 'http://api:3000';
const prisma = new PrismaClient({ log: ['error'] });
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log('PASS: ' + name);
  else { failed++; console.log('FAIL: ' + name + (detail ? ' :: ' + detail : '')); }
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function randB58(n) { let s = ''; for (let i = 0; i < n; i++) s += B58[randomInt(0, B58.length)]; return s; }
const randHex = () => randomBytes(32).toString('hex');
function toUnits(amount, decimals) {
  const [w, f = ''] = String(amount).trim().split('.');
  return BigInt(w || '0') * 10n ** BigInt(decimals) + BigInt(((f + '0'.repeat(decimals)).slice(0, decimals)) || '0');
}
async function req(method, path, token, body) {
  // The API rate-limits by container IP (auth 10/min, money 15/min). The whole
  // suite runs from one IP, so back off and retry when the limiter answers 429;
  // the window is one minute.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* non-json */ }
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
    try {
      const r = await fetch(API + '/health');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('api never became healthy at ' + API);
}
async function register(prefix) {
  const email = prefix + Date.now() + Math.floor(Math.random() * 1e6) + '@example.com';
  const password = 'Str0ngPassw0rd!';
  const r = await req('POST', '/api/auth/register', null, { email, password });
  const token = r.json?.data?.accessToken ?? r.json?.accessToken ?? r.json?.data?.tokens?.accessToken;
  if (!token) throw new Error('register failed: ' + r.text.slice(0, 300));
  return { token, email };
}
async function poolIntent(token, network, asset, denomination) {
  const r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', token, { network, asset, denomination });
  const d = r.json?.data;
  if (!d?.poolAddress || !d?.intentId || !d?.exactAmount) throw new Error('pool intent failed: ' + r.text.slice(0, 300));
  return { poolAddress: d.poolAddress, intentId: d.intentId, exactAmount: String(d.exactAmount) };
}
async function topupIntent(token, network, asset) {
  const r = await req('POST', '/api/escrow/wallet/top-up-intent', token, { network, asset });
  const d = r.json?.data;
  if (!d?.depositAddress || !d?.intentId) throw new Error('topup intent failed: ' + r.text.slice(0, 300));
  return { depositAddress: d.depositAddress, intentId: d.intentId };
}
async function balance(token, network, asset) {
  const r = await req('GET', '/api/escrow/wallet/balance?network=' + network + '&asset=' + asset, token);
  return Number(r.json?.data?.balance ?? NaN);
}
const claim = (token, body) => req('POST', '/api/escrow/wallet/claim-deposit', token, body);
async function seedBroadcast(network, txHash, correlationId) {
  await prisma.signerBroadcast.create({
    data: {
      correlationId,
      payloadHash: 'sweepclaim-test-' + correlationId,
      network,
      status: 'COMPLETED',
      txHash,
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });
}

// ---- stub scenario writers -------------------------------------------------
async function writeTronTx(sig, owner, to, sun) {
  const tx = { result: { txID: sig, raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: owner, to_address: to, amount: Number(sun) } } }], blockNumber: 100 }, ret: [{ contractRet: 'SUCCESS' }] } };
  const info = { result: { id: sig, blockNumber: 100, contractRet: 'SUCCESS', receipt: { result: 'SUCCESS' } } };
  await writeFile('/tron-data/tx_' + sig + '.json', JSON.stringify(tx));
  await writeFile('/tron-data/info_' + sig + '.json', JSON.stringify(info));
}
async function writeSolTx(sig, source, destination, lamports) {
  const tx = {
    slot: 100,
    transaction: {
      message: {
        accountKeys: [],
        instructions: [{
          program: 'system',
          programId: '11111111111111111111111111111111',
          parsed: { type: 'transfer', info: { source, destination, lamports: Number(lamports) } },
        }],
      },
    },
    meta: { err: null, fee: 5000, innerInstructions: [] },
  };
  await writeFile('/sol-data/tx_' + sig + '.json', JSON.stringify(tx));
  await writeFile('/sol-data/health.json', JSON.stringify({ slot: 9000 }));
}

async function testTron() {
  console.log('\n=== TRON: sweep-claim regression ===');
  const attacker = await register('sweepclaim-tron-a');
  const victim = await register('sweepclaim-tron-v');
  const honest = await register('sweepclaim-tron-h');
  const aPool = await poolIntent(attacker.token, 'TRON', 'TRX', '10');
  const aTop = await topupIntent(attacker.token, 'TRON', 'TRX');
  const vTop = await topupIntent(victim.token, 'TRON', 'TRX');
  const victimPlatformAddr = vTop.depositAddress;
  const external = 'T' + randB58(33);
  const taggedSun = toUnits(aPool.exactAmount, 6);

  // 1) Platform-origin tx, amount == attacker tagged ask (would mint a pool note pre-fix).
  const sig1 = randHex();
  await writeTronTx(sig1, victimPlatformAddr, aPool.poolAddress, taggedSun);
  let r = await claim(attacker.token, { txHash: sig1, network: 'TRON', asset: 'TRX', intentId: aPool.intentId });
  check('TRON platform-origin sweep refused (exact tagged amount)', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('TRON attacker balance still 0 after exact-amount sweep claim', (await balance(attacker.token, 'TRON', 'TRX')) === 0);

  // 2) Platform-origin sweep, amount != tagged (the reported fallback exploit).
  const sig2 = randHex();
  await writeTronTx(sig2, victimPlatformAddr, aPool.poolAddress, toUnits('25', 6));
  r = await claim(attacker.token, { txHash: sig2, network: 'TRON', asset: 'TRX', intentId: aPool.intentId });
  check('TRON platform-origin sweep refused (mismatched amount)', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('TRON attacker balance still 0 after mismatched sweep claim', (await balance(attacker.token, 'TRON', 'TRX')) === 0);

  // 3) SignerBroadcast guard: external sender, exact tagged amount, but tx was broadcast by our signer.
  const sig3 = randHex();
  await seedBroadcast('TRON', sig3, 'test_sweep_signer_tron_' + sig3);
  await writeTronTx(sig3, external, aPool.poolAddress, taggedSun);
  r = await claim(attacker.token, { txHash: sig3, network: 'TRON', asset: 'TRX', intentId: aPool.intentId });
  check('TRON SignerBroadcast tx refused (external sender, exact amount)', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));

  // 4) Fallback removed: external sender, wrong amount -> pool intent rejected, NO top-up credit.
  const sig4 = randHex();
  await writeTronTx(sig4, external, aPool.poolAddress, toUnits('25', 6));
  r = await claim(attacker.token, { txHash: sig4, network: 'TRON', asset: 'TRX', intentId: aPool.intentId });
  check('TRON wrong pool denomination rejected (no TOPUP fallback)', r.json?.data?.rejected === true || r.status >= 400, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('TRON attacker balance still 0 after wrong-denomination claim', (await balance(attacker.token, 'TRON', 'TRX')) === 0);

  // 5) Honest pool deposit still credits (exact tagged amount from external sender).
  const hPool = await poolIntent(honest.token, 'TRON', 'TRX', '10');
  const sig5 = randHex();
  await writeTronTx(sig5, external, hPool.poolAddress, toUnits(hPool.exactAmount, 6));
  r = await claim(honest.token, { txHash: sig5, network: 'TRON', asset: 'TRX', intentId: hPool.intentId });
  check('TRON honest tagged pool deposit credits', r.status === 200 && (r.json?.data?.credited === true || !!r.json?.data?.noteId), 'status=' + r.status + ' body=' + r.text.slice(0, 250));

  // 6) Unified uniqueness key: same tx cannot credit a second pool intent.
  const hPool2 = await poolIntent(honest.token, 'TRON', 'TRX', '10');
  r = await claim(honest.token, { txHash: sig5, network: 'TRON', asset: 'TRX', intentId: hPool2.intentId });
  check('TRON same on-chain transfer cannot credit twice', r.status >= 400 || r.json?.data?.duplicate === true || r.json?.data?.rejected === true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));

  // 7) Honest top-up still credits the user's own deposit address.
  const sig6 = randHex();
  await writeTronTx(sig6, external, aTop.depositAddress, toUnits('20', 6));
  r = await claim(attacker.token, { txHash: sig6, network: 'TRON', asset: 'TRX', intentId: aTop.intentId });
  check('TRON honest top-up credits', r.status === 200 && r.json?.data?.credited === true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('TRON honest top-up balance is 20', (await balance(attacker.token, 'TRON', 'TRX')) === 20, 'balance=' + (await balance(attacker.token, 'TRON', 'TRX')));

  // 8) SignerBroadcast guard on the top-up path too.
  const aTop2 = await topupIntent(attacker.token, 'TRON', 'TRX');
  const sig7 = randHex();
  await seedBroadcast('TRON', sig7, 'test_topup_signer_tron_' + sig7);
  await writeTronTx(sig7, external, aTop2.depositAddress, toUnits('5', 6));
  r = await claim(attacker.token, { txHash: sig7, network: 'TRON', asset: 'TRX', intentId: aTop2.intentId });
  check('TRON SignerBroadcast tx refused on top-up path', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('TRON balance unchanged after refused signer top-up', (await balance(attacker.token, 'TRON', 'TRX')) === 20);
}

async function testSolana() {
  console.log('\n=== SOLANA_DEVNET: sweep-claim regression ===');
  const attacker = await register('sweepclaim-sol-a');
  const victim = await register('sweepclaim-sol-v');
  const honest = await register('sweepclaim-sol-h');
  const aPool = await poolIntent(attacker.token, 'SOLANA_DEVNET', 'SOL', '1');
  const aTop = await topupIntent(attacker.token, 'SOLANA_DEVNET', 'SOL');
  const vTop = await topupIntent(victim.token, 'SOLANA_DEVNET', 'SOL');
  const victimPlatformAddr = vTop.depositAddress;
  const external = randB58(44);
  const taggedLamports = toUnits(aPool.exactAmount, 9);

  // 1) Platform-origin sweep, exact attacker tagged amount.
  const sig1 = randB58(88);
  await writeSolTx(sig1, victimPlatformAddr, aPool.poolAddress, taggedLamports);
  let r = await claim(attacker.token, { txHash: sig1, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: aPool.intentId });
  check('SOL platform-origin sweep refused (exact tagged amount)', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('SOL attacker balance still 0 after exact-amount sweep claim', (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')) === 0);

  // 2) SignerBroadcast guard: external sender, exact tagged amount.
  const sig2 = randB58(88);
  await seedBroadcast('SOLANA_DEVNET', sig2, 'test_sweep_signer_sol_' + sig2);
  await writeSolTx(sig2, external, aPool.poolAddress, taggedLamports);
  r = await claim(attacker.token, { txHash: sig2, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: aPool.intentId });
  check('SOL SignerBroadcast tx refused (external sender, exact amount)', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));

  // 3) Fallback removed: external sender, wrong amount -> rejected, no top-up credit.
  const sig3 = randB58(88);
  await writeSolTx(sig3, external, aPool.poolAddress, toUnits('2', 9));
  r = await claim(attacker.token, { txHash: sig3, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: aPool.intentId });
  check('SOL wrong pool denomination rejected (no TOPUP fallback)', r.json?.data?.rejected === true || r.status >= 400, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('SOL attacker balance still 0 after wrong-denomination claim', (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')) === 0);

  // 4) Honest pool deposit still credits.
  const hPool = await poolIntent(honest.token, 'SOLANA_DEVNET', 'SOL', '1');
  const sig4 = randB58(88);
  await writeSolTx(sig4, external, hPool.poolAddress, toUnits(hPool.exactAmount, 9));
  r = await claim(honest.token, { txHash: sig4, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: hPool.intentId });
  check('SOL honest tagged pool deposit credits', r.status === 200 && (r.json?.data?.credited === true || !!r.json?.data?.noteId), 'status=' + r.status + ' body=' + r.text.slice(0, 250));

  // 5) Honest top-up still credits.
  const sig5 = randB58(88);
  await writeSolTx(sig5, external, aTop.depositAddress, toUnits('2', 9));
  r = await claim(attacker.token, { txHash: sig5, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: aTop.intentId });
  check('SOL honest top-up credits', r.status === 200 && r.json?.data?.credited === true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('SOL honest top-up balance is 2', (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')) === 2, 'balance=' + (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')));

  // 6) Unified uniqueness key: same Solana signature cannot credit a second pool intent.
  const hPool2 = await poolIntent(honest.token, 'SOLANA_DEVNET', 'SOL', '1');
  r = await claim(honest.token, { txHash: sig4, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: hPool2.intentId });
  check('SOL same on-chain transfer cannot credit twice', r.status >= 400 || r.json?.data?.duplicate === true || r.json?.data?.rejected === true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));

  // 7) Platform-origin sweep with mismatched amount (the reported fallback exploit) is refused.
  const sig6 = randB58(88);
  await writeSolTx(sig6, victimPlatformAddr, aPool.poolAddress, toUnits('3', 9));
  r = await claim(attacker.token, { txHash: sig6, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: aPool.intentId });
  check('SOL platform-origin sweep refused (mismatched amount)', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('SOL attacker balance still 2 after mismatched sweep claim', (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')) === 2, 'balance=' + (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')));

  // 8) SignerBroadcast guard on the Solana top-up path too.
  const aTop2 = await topupIntent(attacker.token, 'SOLANA_DEVNET', 'SOL');
  const sig7 = randB58(88);
  await seedBroadcast('SOLANA_DEVNET', sig7, 'test_topup_signer_sol_' + sig7);
  await writeSolTx(sig7, external, aTop2.depositAddress, toUnits('1', 9));
  r = await claim(attacker.token, { txHash: sig7, network: 'SOLANA_DEVNET', asset: 'SOL', intentId: aTop2.intentId });
  check('SOL SignerBroadcast tx refused on top-up path', r.status >= 400 && r.json?.data?.credited !== true, 'status=' + r.status + ' body=' + r.text.slice(0, 250));
  check('SOL balance unchanged after refused signer top-up', (await balance(attacker.token, 'SOLANA_DEVNET', 'SOL')) === 2);
}

try {
  await waitHealth();
  await testTron();
  await testSolana();
} catch (e) {
  failed++;
  console.log('FAIL: unhandled test error :: ' + (e?.stack ?? e));
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('\n' + (failed === 0 ? 'ALL SWEEPCLAIM CHECKS PASSED' : failed + ' SWEEPCLAIM CHECK(S) FAILED'));
process.exit(failed === 0 ? 0 : 1);
