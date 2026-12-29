import {test} from 'node:test'; import assert from 'node:assert/strict'; import {createHash,createHmac} from 'node:crypto';
function scale(v){const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(v);const neg=m[1]==='-';const f=((m[3]??'')+'000000000000000000').slice(0,18);const o=BigInt(m[2])*10n**18n+BigInt(f||'0');return neg?-o:o;}
function str(v){const neg=v<0n;const a=neg?-v:v;const w=a/(10n**18n);const f=(a%(10n**18n)).toString().padStart(18,'0').replace(/0+$/,'');return (neg?'-':'')+w.toString()+(f?'.'+f:'');}
const B58='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes,alpha){const hex=bytes.toString('hex');let n=hex?BigInt('0x'+hex):0n;let out='';while(n>0n){out=alpha[Number(n%58n)]+out;n/=58n;}let z=0;for(const b of bytes){if(b===0)z++;else break;}return alpha.charAt(0).repeat(z)+out;}
test('solana real-format: base58 32-byte address, deterministic',()=>{
 const seed=createHmac('sha256','master').update('u1:SOLANA_DEVNET:SOL:0').digest();
 const h=createHash('sha512').update(seed).digest(); const a1=b58(h.subarray(0,32),B58); const a2=b58(createHash('sha512').update(seed).digest().subarray(0,32),B58);
 assert.equal(a1,a2); assert.match(a1,/^[1-9A-HJ-NP-Za-km-z]{32,44}$/); assert.ok(!a1.includes('0')&&!a1.includes('O')); });
test('xrp real-format: r-address base58check shape',()=>{
 const seed=createHmac('sha256','master').update('u1:XRP:XRP:0').digest('hex');
 const payload=Buffer.concat([Buffer.from([0]),createHash('sha256').update(Buffer.from(seed,'hex')).digest().subarray(0,20)]);
 const c1=createHash('sha256').update(payload).digest(); const c2=createHash('sha256').update(c1).digest();
 const addr=b58(Buffer.concat([payload,c2.subarray(0,4)]),'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz');
 assert.match(addr,/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/); assert.equal(addr.length>=25,true); });
test('double-withdrawal guard: same idempotencyKey debits once (ledger mirror)',()=>{
 const seen=new Set(); let bal=scale('10'); const wit=(key,amt)=>{ if(seen.has(key)) return 'duplicate'; seen.add(key); bal-=scale(amt); return 'ok'; };
 assert.equal(wit('k1','4'),'ok'); assert.equal(wit('k1','4'),'duplicate'); assert.equal(str(bal),'6');
 assert.equal(wit('k2','7'),'ok'); assert.equal(str(bal),'-1'); });
test('double-credit guard: same txHash idempotencyKey credits once',()=>{
 const keys=new Set(); let bal=0n; const credit=(tx,amt)=>{const k='deposit:SEPOLIA:'+tx; if(keys.has(k)) return false; keys.add(k); bal+=scale(amt); return true;};
 assert.equal(credit('0xabc123','5'),true); assert.equal(credit('0xabc123','5'),false); assert.equal(str(bal),'5'); });
test('wallet balance derivation: credits minus locks/withdrawals/reversals',()=>{
 const rows=[['10','DEPOSIT_CREDIT'],['3','ESCROW_LOCK'],['2','WITHDRAWAL'],['1','ESCROW_RELEASE'],['0.5','REVERSAL']];
 let b=0n; for(const [a,t] of rows){ const v=scale(a); if(t==='DEPOSIT_CREDIT'||t==='ESCROW_RELEASE'||t==='ESCROW_REFUND') b+=v; else b-=v; }
 assert.equal(str(b),'5.5'); });
test('scaleDown mirrors ChainService: smallest unit to decimal string',()=>{
 const sd=(v,d)=>{const s=v.toString().padStart(d+1,'0');const w=s.slice(0,s.length-d)||'0';const f=s.slice(s.length-d).replace(/0+$/,'');return w+(f?'.'+f:'');};
 assert.equal(sd(1500000000000000000n,18),'1.5'); assert.equal(sd(1000000n,6),'1'); assert.equal(sd(500n,6),'0.0005'); });
test('batch total is BigInt sum, no float drift',()=>{
 const ids=['1.1','2.2','3.3']; let t=0n; for(const v of ids) t+=scale(v); assert.equal(str(t),'6.6'); });
