// Dynamic regression (Docker, main-built image): pool deposits must mint the
// intent's OWN stored denomination. Pre-fix, creditTopUp took the first
// configured denomination within 1 unit below the received amount, so a
// 0.1 BTC deposit minted 0.001, 1 ETH minted 0.01, 1 SOL minted 0.1 (BNB/XMR
// same shape). Exercises the affected close-tier pairs end-to-end (TRON as
// the spaced-tier control, XMR 10 as the widest affected tier) through
// handleScanTransfer, plus negative legacy/mismatch cases.
//   node docker-pool-denom-inner.mjs [fixed]
// Runs with cwd=/app; /data = tron_stubdata volume shared with tron-stub/xmr-stub.
import { writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';

const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 500))); if (!c) FAILED = 1; };
const note = (s) => console.log('[pooldenom] ' + s);
const { EscrowService } = await import('/app/dist/services/escrow.service.js');
const escrow = new EscrowService();

async function req(m, p, b, t) {
  const h = { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
  const r = await fetch(BASE + p, { method: m, headers: h, body: b !== undefined ? JSON.stringify(b) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}
async function waitHealth() {
  for (let i = 0; i < 30; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) return; } catch {} await new Promise((s) => setTimeout(s, 4000)); }
  throw new Error('api never healthy');
}
const suf = String(Date.now());
const pw = 'Str0ng' + suf + 'Passw0rd!';
const ATTACKER_HEX = '41' + 'aa'.repeat(20);
function stubTronTx(sig, toB58, sun) {
  writeFileSync('/data/tx_' + sig + '.json', JSON.stringify({ result: { txID: sig, raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: ATTACKER_HEX, to_address: toB58, amount: Number(sun) } } }], blockNumber: 100 } } }));
  writeFileSync('/data/info_' + sig + '.json', JSON.stringify({ result: { id: sig, blockNumber: 100, contractRet: 'SUCCESS' } }));
}
const toAtomic = (decimals) => (d) => { const [w, f = ''] = String(d).split('.'); return BigInt(w || '0') * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0'); };
const toSun = toAtomic(6);
const toAtomic12 = toAtomic(12);
const notesOf = async (userId) => prisma.poolNote.findMany({ where: { userId, status: 'UNSPENT' }, orderBy: { createdAt: 'asc' } });
async function register(tag) {
  const email = tag + suf + '@example.com';
  let r = await req('POST', '/api/auth/register', { email, password: pw });
  let token = r.json?.data?.accessToken;
  if (!token) {
    // EMAIL_VERIFICATION_REQUIRED=true: register issues no tokens until the
    // mailbox is proven, so verify via the DB-stored row + log in instead.
    // The token is stored hashed; mint a fresh one by updating the row to a
    // known raw token's hash is not possible here, so instead flip the user
    // to verified and log in (login tokens are issued for verified users).
    await prisma.user.updateMany({ where: { email }, data: { emailVerifiedAt: new Date() } });
    r = await req('POST', '/api/auth/login', { email, password: pw });
    token = r.json?.data?.accessToken;
  }
  return { token, id: r.json?.data?.user?.id, raw: r.text, status: r.status };
}

try {
  await waitHealth();
  note('=== TRON control: 100 TRX intent mints 100 (spaced tiers, already correct) ===');
  await prisma.depositIntent.updateMany({ where: { network: 'TRON', asset: 'TRX', kind: 'POOL', status: { in: ['PENDING', 'CONFIRMING'] } }, data: { status: 'EXPIRED' } });
  const tronUser = await register('denomtron');
  check('tron user registered', !!tronUser.token, tronUser.raw);
  let r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'TRON', asset: 'TRX', denomination: '100' }, tronUser.token);
  check('tron 100 intent 201', r.status === 201, r.text);
  const tronExact = r.json?.data?.exactAmount; const tronPoolAddr = r.json?.data?.poolAddress; const tronIntentId = r.json?.data?.intentId;
  const tronRow = await prisma.depositIntent.findUnique({ where: { id: tronIntentId } });
  check('tron intent stores denomination=100 column', tronRow?.denomination?.toString() === '100', JSON.stringify({ denom: tronRow?.denomination?.toString(), expected: tronRow?.expectedAmount?.toString() }));
  const sigTron = 'deadbeef' + String(suf).padStart(56, '0').slice(-56);
  stubTronTx(sigTron, tronPoolAddr, toSun(tronExact));
  await escrow.handleScanTransfer({ txHash: sigTron, network: 'TRON', asset: 'TRX', toAddress: tronPoolAddr });
  const tronNotes = await notesOf(tronUser.id);
  check('tron deposit mints 100 note', tronNotes.length === 1 && tronNotes[0].denomination.toString() === '100', JSON.stringify(tronNotes));

  note('=== TRON close-tier shape: 10 TRX intent mints 10, not a lower tier ===');
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'TRON', asset: 'TRX', denomination: '10' }, tronUser.token);
  check('tron 10 intent 201', r.status === 201, r.text);
  const t10Exact = r.json?.data?.exactAmount; const t10Id = r.json?.data?.intentId;
  const sig10 = 'cafebabe' + String(suf).padStart(56, '1').slice(-56);
  stubTronTx(sig10, tronPoolAddr, toSun(t10Exact));
  await escrow.handleScanTransfer({ txHash: sig10, network: 'TRON', asset: 'TRX', toAddress: tronPoolAddr });
  const tronNotes2 = await notesOf(tronUser.id);
  check('tron 10 deposit mints 10 note alongside 100', tronNotes2.length === 2 && tronNotes2.slice().sort((a, b) => Number(a.denomination.toString()) - Number(b.denomination.toString())).map((n) => n.denomination.toString()).join(',') === '10,100', JSON.stringify(tronNotes2.map((n) => n.denomination.toString())));

  note('=== XMR affected tier: 10 XMR intent mints 10 (pre-fix minted 0.1) ===');
  await prisma.depositIntent.updateMany({ where: { network: 'MONERO', asset: 'XMR', kind: 'POOL', status: { in: ['PENDING', 'CONFIRMING'] } }, data: { status: 'EXPIRED' } });
  const xmrUser = await register('denomxmr');
  check('xmr user registered', !!xmrUser.token, xmrUser.raw);
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'MONERO', asset: 'XMR', denomination: '10' }, xmrUser.token);
  check('xmr 10 intent 201', r.status === 201, r.text);
  const xmrExact = r.json?.data?.exactAmount; const xmrPoolAddr = r.json?.data?.poolAddress; const xmrIntentId = r.json?.data?.intentId;
  const xmrRow = await prisma.depositIntent.findUnique({ where: { id: xmrIntentId } });
  check('xmr intent stores denomination=10 column', xmrRow?.denomination?.toString() === '10', JSON.stringify({ denom: xmrRow?.denomination?.toString(), expected: xmrRow?.expectedAmount?.toString() }));
  const xmrTxid = 'aa11bb22' + String(suf).padStart(56, '0').slice(-56);
  writeFileSync('/data/xmr_tx_' + xmrTxid + '.json', JSON.stringify({ transfers: [{ type: 'in', txid: xmrTxid, address: xmrPoolAddr, amount: Number(toAtomic12(xmrExact)), confirmations: 20, double_spend_seen: false }] }));
  await escrow.handleScanTransfer({ txHash: xmrTxid, network: 'MONERO', asset: 'XMR', toAddress: xmrPoolAddr });
  const xmrNotes = await notesOf(xmrUser.id);
  check('xmr 10 deposit mints 10 note (not 0.1)', xmrNotes.length === 1 && xmrNotes[0].denomination.toString() === '10', JSON.stringify(xmrNotes));

  note('=== XMR mid tier: 1 XMR intent mints 1 (pre-fix minted 0.1) ===');
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'MONERO', asset: 'XMR', denomination: '1' }, xmrUser.token);
  check('xmr 1 intent 201', r.status === 201, r.text);
  const xmr1Exact = r.json?.data?.exactAmount;
  const xmrTxid1 = 'cc33dd44' + String(suf).padStart(56, '1').slice(-56);
  writeFileSync('/data/xmr_tx_' + xmrTxid1 + '.json', JSON.stringify({ transfers: [{ type: 'in', txid: xmrTxid1, address: xmrPoolAddr, amount: Number(toAtomic12(xmr1Exact)), confirmations: 20, double_spend_seen: false }] }));
  await escrow.handleScanTransfer({ txHash: xmrTxid1, network: 'MONERO', asset: 'XMR', toAddress: xmrPoolAddr });
  const xmrNotes2 = await notesOf(xmrUser.id);
  check('xmr deposits mint 10 and 1 notes', xmrNotes2.length === 2 && xmrNotes2.map((n) => n.denomination.toString()).sort().join(',') === '1,10', JSON.stringify(xmrNotes2.map((n) => n.denomination.toString())));

  note('=== negative: legacy ambiguous TRON intent with tampered stored denomination refuses to mint wrong note ===');
  // A POOL intent whose stored denomination (10) disagrees with the amount its
  // expectedAmount tags (100+off) must never mint: resolvePoolDenomination
  // window check + creditPoolDepositTx stored-vs-passed check both refuse.
  const victim = await register('denomneg');
  check('neg user registered', !!victim.token, victim.raw);
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'TRON', asset: 'TRX', denomination: '100' }, victim.token);
  check('neg intent 201', r.status === 201, r.text);
  const negExact = r.json?.data?.exactAmount; const negId = r.json?.data?.intentId; const negPoolAddr = r.json?.data?.poolAddress;
  await prisma.depositIntent.update({ where: { id: negId }, data: { denomination: '10' } });
  const sigNeg = 'feedface' + String(suf).slice(0,56).padStart(56, '2');
  stubTronTx(sigNeg, negPoolAddr, toSun(negExact));
  let negErr = null;
  try { await escrow.handleScanTransfer({ txHash: sigNeg, network: 'TRON', asset: 'TRX', toAddress: negPoolAddr }); } catch (e) { negErr = e; }
  const negNotes = await notesOf(victim.id);
  check('tampered-denomination deposit mints NO wrong note', negNotes.length === 0, JSON.stringify(negNotes) + ' err=' + negErr?.message);
  check('tampered-denomination deposit refused (error or uncredited)', !!negErr || (await prisma.depositIntent.findUnique({ where: { id: negId } }))?.status !== 'CREDITED', String(negErr?.message || 'no-error'));

  note('=== negative: plain untagged amount still matches no intent ===');
  const sigPlain = 'baddc0de' + String(suf).slice(0,56).padStart(56, '3');
  stubTronTx(sigPlain, negPoolAddr, 100000000n); // exactly 100 TRX, untagged
  let plainErr = null;
  try { await escrow.handleScanTransfer({ txHash: sigPlain, network: 'TRON', asset: 'TRX', toAddress: negPoolAddr }); } catch (e) { plainErr = e; }
  check('plain 100 TRX refused (no tagged intent matches)', !!plainErr && /does not match/.test(plainErr.message), plainErr?.message);
  check('no notes minted by plain or tampered variants', (await notesOf(victim.id)).length === 0);
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary ===');
console.log(FAILED === 0 ? 'ALL POOLDENOM CHECKS PASSED' : 'SOME POOLDENOM CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
