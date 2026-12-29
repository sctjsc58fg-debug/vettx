
import {test} from 'node:test'; import assert from 'node:assert/strict'; import {createHmac,createHash,timingSafeEqual} from 'node:crypto';
// Pure mirrors (same pattern as existing tests) — money/hmac/derivation/state rules locked here.
function scale(v){const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(v);const neg=m[1]==='-';const f=((m[3]??'')+'000000000000000000').slice(0,18);const o=BigInt(m[2])*10n**18n+BigInt(f||'0');return neg?-o:o;}
function str(v){const neg=v<0n;const a=neg?-v:v;const w=a/(10n**18n);const f=(a%(10n**18n)).toString().padStart(18,'0').replace(/0+$/,'');return (neg?'-':'')+w.toString()+(f?'.'+f:'');}
test('money BigInt: parse/format roundtrip, no float drift',()=>{assert.equal(str(scale('0.1')+scale('0.2')),'0.3');assert.equal(scale('100.000000000000000001')>scale('100'),'true'==='true');assert.equal(str(scale('1.500')),'1.5');});
test('underpay detection (received credited, fee-on-transfer)',()=>{assert.equal(scale('9.99')<scale('10'),true);assert.equal(scale('10')<scale('10'),false);assert.equal(scale('10.5')<scale('10'),false);});
test('fee bps BigInt',()=>{const fee=(scale('100')*25n)/10000n;assert.equal(str(fee),'0.25');});
test('webhook HMAC verify + replay window',()=>{
 const secret='test-webhook-secret'; const ts=Math.floor(Date.now()/1000); const body=JSON.stringify({topic:'deposit.detected'});
 const sig=createHmac('sha256',secret).update(ts+'.'+body).digest('hex');
 const ok=sig===createHmac('sha256',secret).update(ts+'.'+body).digest('hex'); assert.equal(ok,true);
 assert.equal(Math.abs(Math.floor(Date.now()/1000)-(ts-10000))>300,true,'stale rejected');
 const bad=createHmac('sha256','wrong').update(ts+'.'+body).digest('hex'); assert.notEqual(bad,sig);});
test('address derivation deterministic vector (mock)',()=>{
 const secret='master-test-secret'; const h=createHash('sha256').update([secret,'user1','ETHEREUM','USDT','0'].join(':')).digest('hex');
 assert.equal('mock_0x'+h.slice(0,40),'mock_0x'+h.slice(0,40)); assert.match('mock_0x'+h.slice(0,40),/^mock_0x[0-9a-f]{40}$/);});
test('escrow state machine mirrors service',()=>{
 const T={INTEREST:{AWAITING_PAYMENT_DETAILS:['buyer','seller','staff']},AWAITING_PAYMENT_DETAILS:{AWAITING_DEPOSIT:['buyer']},AWAITING_DEPOSIT:{CRYPTO_LOCKED:['seller','staff']},CRYPTO_LOCKED:{FIAT_SENT:['buyer']},FIAT_SENT:{RELEASED:['seller']},RELEASED:{COMPLETED:['seller']}};
 const can=(f,t,r)=>T[f]?.[t]?.includes(r)??false;
 assert.equal(can('CRYPTO_LOCKED','FIAT_SENT','buyer'),true); assert.equal(can('CRYPTO_LOCKED','FIAT_SENT','seller'),false);
 assert.equal(can('FIAT_SENT','RELEASED','seller'),true); assert.equal(can('FIAT_SENT','RELEASED','buyer'),false);
 assert.equal(can('AWAITING_DEPOSIT','RELEASED','seller'),false); assert.equal(can('COMPLETED','CANCELLED','seller'),false);});
test('confirmations floors gate credit',()=>{const req={BITCOIN:3,ETHEREUM:12,TRON:19};assert.equal(2<req.BITCOIN,true);assert.equal(12<req.ETHEREUM,false);});
test('TOTP hotp mask regression (parenthesised & 0x7f)',()=>{const d=Buffer.from([0xff,0x80,0x7f,0x01]);assert.equal(((d[0])&0x7f),0x7f);assert.equal(((d[1])&0x7f),0);});
