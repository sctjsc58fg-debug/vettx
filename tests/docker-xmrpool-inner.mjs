// Dynamic regression (inside Docker, main-built image): Monero subaddress
// 0 must never be stolen by the pool. User XMR subaddresses are allocated
// from a global index (first user gets 0 = primary address); pool intents
// hardcoded index 0 and upserted that row onto '__pool__', reassigning the
// first user's address to the pool.
//   node docker-xmrpool-inner.mjs [vuln|fixed]
// Runs with cwd=/app in the runner image; /data = tron_stubdata volume
// shared with xmr-stub (monero-wallet-rpc test double).
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';

const MODE = process.argv[2] || 'fixed';
const BASE = process.env.API_BASE || 'http://api:3000';
const prisma = new PrismaClient();
let FAILED = 0;
const check = (n, c, e = '') => { console.log((c ? 'PASS: ' : 'FAIL: ') + n + (c ? '' : ' :: ' + String(e).slice(0, 400))); if (!c) FAILED = 1; };
const note = (s) => console.log('[xmrpool] ' + s);
const { EscrowService } = await import('/app/dist/services/escrow.service.js');
const escrow = new EscrowService();
const { poolService } = await import('/app/dist/services/pool.service.js');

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
const toAtomic = (dec) => { const [w, f = ''] = dec.split('.'); return (BigInt(w) * 10n ** 12n + BigInt((f + '000000000000').slice(0, 12))).toString(); };
const fakeAddr = (idx) => '4' + String(idx).padStart(94, '1');

try {
  await waitHealth();
  // Hygiene: wipe XMR deposit rows + pool intents from earlier runs so
  // allocation order in this scenario is deterministic.
  await prisma.depositIntent.deleteMany({ where: { network: 'MONERO' } });
  await prisma.depositAddress.deleteMany({ where: { network: 'MONERO' } });
  const suf = String(Date.now());
  const pw = 'Str0ng' + suf + 'Passw0rd!';
  note('=== victim (first XMR user) gets a deposit address ===');
  const registerLogin = async (email) => {
    let rr = await req('POST', '/api/auth/register', { email, password: pw });
    const uid = rr.json?.data?.user?.id;
    // Stack requires email verification -> no token from register. Verify in DB then login.
    if (uid) await prisma.user.update({ where: { id: uid }, data: { emailVerifiedAt: new Date() } });
    if (!rr.json?.data?.accessToken) rr = await req('POST', '/api/auth/login', { email, password: pw });
    return { token: rr.json?.data?.accessToken, id: rr.json?.data?.user?.id, text: rr.text };
  };
  const vicReg = await registerLogin('xmrpoolvictim' + suf + '@example.com'); const victimToken = vicReg.token; const victimId = vicReg.id;
  const othReg = await registerLogin('xmrpoolother' + suf + '@example.com'); const otherToken = othReg.token; const otherId = othReg.id;
  let r = { text: vicReg.text + othReg.text };
  check('users registered', !!victimToken && !!otherToken, r.text);
  r = await req('POST', '/api/escrow/deposit-address', { network: 'MONERO', asset: 'XMR' }, victimToken);
  const victimAddr = r.json?.data?.address;
  note('victim address=' + victimAddr);
  check('victim address is subaddress index 0', victimAddr === fakeAddr(1), victimAddr);
  let row = await prisma.depositAddress.findUnique({ where: { network_address: { network: 'MONERO', address: victimAddr } } });
  check('row owned by victim at index 0', row?.userId === victimId && row?.derivationIndex === 1, JSON.stringify(row));

  note('=== other user creates a POOL deposit intent (MONERO 1 XMR) ===');
  r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'MONERO', asset: 'XMR', denomination: '1' }, otherToken);
  check('pool intent created', r.status === 201, r.text);
  const poolAddr = r.json?.data?.poolAddress; const poolIntentId = r.json?.data?.intentId; const poolExact = r.json?.data?.exactAmount;
  note('poolAddress=' + poolAddr + ' exact=' + poolExact);
  const poolRow = await prisma.depositAddress.findUnique({ where: { network_address: { network: 'MONERO', address: poolAddr } } });
  const victimRowAfter = await prisma.depositAddress.findUnique({ where: { network_address: { network: 'MONERO', address: victimAddr } } });

  if (MODE === 'vuln') {
    if (poolAddr === victimAddr && victimRowAfter?.userId === '__pool__') {
      note('VULNERABLE CONFIRMED: pool stole subaddress 0 ??? victim row reassigned to __pool__');
    } else {
      check('expected pool theft of index 0 on pre-fix code', false, JSON.stringify({ poolAddr, victimAddr, owner: victimRowAfter?.userId }));
    }
    // victim re-requesting an address gets a DIFFERENT one now
    r = await req('POST', '/api/escrow/deposit-address', { network: 'MONERO', asset: 'XMR' }, victimToken);
    check('VULN: victim lost original address (new one issued)', r.json?.data?.address !== victimAddr, r.text);
  } else {
    check('pool address is NOT victim subaddress 0', poolAddr !== victimAddr, poolAddr);
    check('pool owns a dedicated allocated index', poolRow?.userId === '__pool__' && poolRow?.derivationIndex === 0, JSON.stringify(poolRow));
    check('victim row intact', victimRowAfter?.userId === victimId && victimRowAfter?.derivationIndex === 1, JSON.stringify(victimRowAfter));
    r = await req('POST', '/api/escrow/deposit-address', { network: 'MONERO', asset: 'XMR' }, victimToken);
    check('victim keeps same address on re-request', r.json?.data?.address === victimAddr, r.text);
    // second pool intent reuses the same dedicated pool address
    r = await req('POST', '/api/escrow/wallet/pool/deposit-intent', { network: 'MONERO', asset: 'XMR', denomination: '1' }, victimToken);
    check('pool address stable across intents', r.status === 201 && r.json?.data?.poolAddress === poolAddr, r.text);

    note('=== pool deposit to dedicated address credits the intent owner (tagged amount) ===');
    const exactAtomic = toAtomic(poolExact || '1');
    const txid = ('ab' + suf + 'c'.repeat(64)).slice(0, 64).replace(/[^0-9a-f]/g, 'd');
    writeFileSync('/data/xmr_tx_' + txid + '.json', JSON.stringify({ transfers: [{ type: 'in', txid, address: poolAddr, amount: Number(exactAtomic), confirmations: 20, double_spend_seen: false }] }));
    await escrow.handleScanTransfer({ txHash: txid, network: 'MONERO', asset: 'XMR', toAddress: poolAddr });
    const otherNotes = await prisma.poolNote.findMany({ where: { userId: otherId, status: 'UNSPENT' } });
    const victimNotes = await prisma.poolNote.findMany({ where: { userId: victimId, status: 'UNSPENT' } });
    note('other notes=' + otherNotes.length + ' victim notes=' + victimNotes.length);
    check('pool depositor credited canonical 1 XMR note', otherNotes.length === 1 && otherNotes[0].denomination.toString() === '1', JSON.stringify(otherNotes));
    check('victim not credited pool note', victimNotes.length === 0, JSON.stringify(victimNotes));

    note('=== victim top-up deposit to THEIR subaddress 0 credits victim balance ===');
    r = await req('POST', '/api/escrow/wallet/top-up-intent', { network: 'MONERO', asset: 'XMR' }, victimToken);
    check('victim topup intent (same addr0)', r.json?.data?.depositAddress === victimAddr, r.text);
    const txid2 = ('ef' + suf + 'a'.repeat(64)).slice(0, 64).replace(/[^0-9a-f]/g, 'b');
    writeFileSync('/data/xmr_tx_' + txid2 + '.json', JSON.stringify({ transfers: [{ type: 'in', txid: txid2, address: victimAddr, amount: 500000000000, confirmations: 20, double_spend_seen: false }] }));
    await escrow.handleScanTransfer({ txHash: txid2, network: 'MONERO', asset: 'XMR', toAddress: victimAddr });
    r = await req('GET', '/api/escrow/wallet/balance?network=MONERO&asset=XMR', undefined, victimToken);
    check('victim balance credited 0.5 XMR', r.json?.data?.balance === '0.5', r.text);

    note('=== fundFromBalance sweep lands on dedicated pool subaddress (signer account 0) ===');
    r = await req('POST', '/api/escrow/wallet/pool/fund-from-balance', { network: 'MONERO', asset: 'XMR', denomination: '0.1', idempotencyKey: 'xmrpool-fund-' + suf }, victimToken);
    note('fund: ' + r.status + ' ' + r.text);
    check('sweep note UNSPENT after signer send', r.status === 201 && r.json?.data?.note?.status === 'UNSPENT', r.text);
    const last = existsSync('/data/xmr_transfer_last.json') ? JSON.parse(readFileSync('/data/xmr_transfer_last.json', 'utf8')) : null;
    note('last transfer: ' + JSON.stringify(last));
    check('sweep destination is dedicated pool subaddress', last?.destinations?.[0]?.address === poolAddr && last?.account_index === 0, JSON.stringify(last));
  }
} catch (e) {
  console.log('FATAL', e?.stack || e); FAILED = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
}
console.log('=== summary (MODE=' + MODE + ') ===');
console.log(FAILED === 0 ? 'ALL XMRPOOL CHECKS PASSED' : 'SOME XMRPOOL CHECKS FAILED');
process.exit(FAILED ? 1 : 0);
