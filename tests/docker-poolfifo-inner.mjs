// Dynamic regression (inside Docker, main-built image): pool deposits on
// the SHARED hot wallet must not be attributed FIFO by denomination alone.
// Attacker opens the earliest intent for a denomination (free), the honest
// user deposits that denomination next, and pre-fix the honest payment
// mints the ATTACKER's spendable note.
//   node docker-poolfifo-inner.mjs [vuln|fixed]
// Fix: each POOL intent carries a unique tagged exact amount
// (denomination + micro-offset); only the intent whose tagged amount was
// actually sent can be credited.
// Runs with cwd=/app in the runner image; /data = tron_stubdata volume.
import { writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';

const MODE = process.argv[2] || 'fixed';
const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 400))); if (!c) FAILED = 1; };
const note = (s) => console.log('[poolfifo] ' + s);
const { EscrowService } = await import('/app/dist/services/escrow.service.js');
const escrow = new EscrowService();

async function req(m, p, b, t) {
  const h = { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
  const r = await fetch(BASE + p, { method: m, headers: h, body: b !== undefined ? JSON.stringify(b) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}
async function waitHealth() {
  for (let i = 0; i < 24; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) return; } catch {} await new Promise((s) => setTimeout(s, 5000)); }
  throw new Error('api never healthy');
}
const ATTACKER_HEX = '41' + 'aa'.repeat(20);
function stubTx(sig, toB58, sun) {
  writeFileSync('/data/tx_' + sig + '.json', JSON.stringify({ result: { txID: sig, raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: ATTACKER_HEX, to_address: toB58, amount: Number(sun) } } }], blockNumber: 100 } } }));
  writeFileSync('/data/info_' + sig + '.json', JSON.stringify({ result: { id: sig, blockNumber: 100, contractRet: 'SUCCESS' } }));
}
const toSun = (dec) => { const [w, f = ''] = dec.split('.'); return BigInt(w) * 1000000n + BigInt((f + '000000').slice(0, 6)); };
const notesOf = async (userId) => prisma.poolNote.findMany({ where: { userId, status: 'UNSPENT' }, orderBy: { createdAt: 'asc' } });

try {
  await waitHealth();
  // Test-DB hygiene: expire stale open TRON POOL intents from earlier runs
  // so FIFO ordering in this scenario is deterministic.
  await prisma.depositIntent.updateMany({ where: { network: 'TRON', asset: 'TRX', kind: 'POOL', status: { in: ['PENDING', 'CONFIRMING'] } }, data: { status: 'EXPIRED' } });
  const suf = String(Date.now());
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  note('=== register attacker + honest; attacker opens POOL intent FIRST ===');
  const registerLogin = async (email) => {
    let rr = await req('POST', '/api/auth/register', { email, password: pw });
    const uid = rr.json?.data?.user?.id;
    // Stack requires email verification -> register returns no token. Verify in DB then login.
    if (uid) await prisma.user.update({ where: { id: uid }, data: { emailVerifiedAt: new Date() } });
    if (!rr.json?.data?.accessToken) rr = await req('POST', '/api/auth/login', { email, password: pw });
    return { token: rr.json?.data?.accessToken, id: rr.json?.data?.user?.id, text: rr.text };
  };
  const atkReg = await registerLogin('fifoattacker' + suf + '@example.com'); const atkToken = atkReg.token; const atkId = atkReg.id;
  const honReg = await registerLogin('fifohonest' + suf + '@example.com'); const honToken = honReg.token; const honId = honReg.id;
  let r = { text: atkReg.text + honReg.text };
  check('users registered', !!atkToken && !!honToken, r.text);
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'TRON', asset: 'TRX', denomination: '10' }, atkToken);
  check('attacker intent created', r.status === 201, r.text);
  const atkIntent = r.json?.data?.intentId; const atkExact = r.json?.data?.exactAmount;
  const poolAddr = r.json?.data?.poolAddress;
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'TRON', asset: 'TRX', denomination: '10' }, honToken);
  check('honest intent created', r.status === 201, r.text);
  const honIntent = r.json?.data?.intentId; const honExact = r.json?.data?.exactAmount;
  note('pool=' + poolAddr + ' atkIntent=' + atkIntent + ' exact=' + atkExact + ' | honIntent=' + honIntent + ' exact=' + honExact);
  check('same shared pool address', r.json?.data?.poolAddress === poolAddr, r.text);

  if (MODE === 'vuln') {
    note('=== honest user deposits plain 10 TRX to the shared pool address ===');
    const sig = (suf + 'a'.repeat(64)).slice(0,64).replace(/[^0-9a-f]/g,'b');
    stubTx(sig, poolAddr, 10000000n);
    const scanRes = await escrow.handleScanTransfer({ txHash: sig, network: 'TRON', asset: 'TRX', toAddress: poolAddr });
    note('handleScanTransfer -> ' + JSON.stringify(scanRes).slice(0, 400));
    const atkNotes = await notesOf(atkId); const honNotes = await notesOf(honId);
    note('attacker notes=' + atkNotes.length + ' honest notes=' + honNotes.length);
    if (atkNotes.length === 1 && atkNotes[0].denomination.toString() === '10' && honNotes.length === 0) {
      note('VULNERABLE CONFIRMED: honest deposit minted the (never-paying) attacker intent\'s spendable note');
    } else {
      check('expected FIFO theft on pre-fix code', false, JSON.stringify({ atkNotes: atkNotes.length, honNotes: honNotes.length }));
    }
  } else {
    check('tagged exact amounts differ per intent', !!atkExact && !!honExact && atkExact !== honExact, atkExact + ' vs ' + honExact);
    check('tagged amounts are denom + <1 unit offset', toSun(atkExact) > 10000000n && toSun(atkExact) < 11000000n && toSun(honExact) > 10000000n && toSun(honExact) < 11000000n, atkExact + ',' + honExact);
    note('=== honest user sends THEIR tagged exact amount ===');
    // 64 hex chars, nonces at the FRONT (slice(-64) would drop a prefix nonce)
    const sig = ('c9' + suf.slice(-10) + String(Date.now()).slice(-12) + 'd'.repeat(64)).slice(0, 64).replace(/[^0-9a-f]/g, 'e');
    stubTx(sig, poolAddr, toSun(honExact));
    try {
      const scanRes = await escrow.handleScanTransfer({ txHash: sig, network: 'TRON', asset: 'TRX', toAddress: poolAddr });
      note('scanRes=' + JSON.stringify(scanRes).slice(0, 400));
    } catch (e) { note('scan error: ' + (e?.message || e)); throw e; }
    const atkNotes = await notesOf(atkId); const honNotes = await notesOf(honId);
    note('attacker notes=' + atkNotes.length + ' honest notes=' + honNotes.length + ' denom=' + honNotes[0]?.denomination?.toString());
    check('honest intent credited with canonical 10 note', honNotes.length === 1 && honNotes[0].denomination.toString() === '10', JSON.stringify(honNotes));
    check('attacker (earlier intent, never paid) got nothing', atkNotes.length === 0, JSON.stringify(atkNotes));
    const honIntentRow = await prisma.depositIntent.findUnique({ where: { id: honIntent } });
    check('honest intent CREDITED', honIntentRow?.status === 'CREDITED', honIntentRow?.status);
    const atkIntentRow = await prisma.depositIntent.findUnique({ where: { id: atkIntent } });
    check('attacker intent still open/uncredited', atkIntentRow?.status === 'PENDING' || atkIntentRow?.status === 'CONFIRMING', atkIntentRow?.status);

    note('=== plain untagged denomination amount matches NO intent ===');
    const sig2 = (suf.slice(-8) + String(Date.now()).slice(-10) + 'f'.repeat(64)).slice(-64).replace(/[^0-9a-f]/g,'a');
    stubTx(sig2, poolAddr, 10000000n);
    let err = null;
    try { await escrow.handleScanTransfer({ txHash: sig2, network: 'TRON', asset: 'TRX', toAddress: poolAddr }); } catch (e) { err = e; }
    note('plain send err=' + (err?.message || 'no'));
    check('plain 10 TRX refused (no tagged intent matches)', !!err && /does not match/.test(err.message), err?.message);
    const atkNotesEnd = await prisma.poolNote.findMany({ where: { userId: atkId }, select: { status: true } });
    const honNotesEnd = await prisma.poolNote.findMany({ where: { userId: honId }, select: { status: true } });
    check('no extra notes minted', atkNotesEnd.length === 0 && honNotesEnd.length === 1, 'atk=' + JSON.stringify(atkNotesEnd) + ' hon=' + JSON.stringify(honNotesEnd));
    const honAllNotes = await prisma.poolNote.findMany({ where: { userId: honId }, select: { status: true, denomination: true } });
    check('honest has exactly one note total (any status)', honAllNotes.length === 1, JSON.stringify(honAllNotes));
  }
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary (MODE=' + MODE + ') ===');
console.log(FAILED === 0 ? 'ALL POOLFIFO CHECKS PASSED' : 'SOME POOLFIFO CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
