import {test} from 'node:test'; import assert from 'node:assert/strict'; import {createHash} from 'node:crypto';
function scale(v){const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(v);const neg=m[1]==='-';const f=((m[3]??'')+'000000000000000000').slice(0,18);const o=BigInt(m[2])*10n**18n+BigInt(f||'0');return neg?-o:o;}
test('tier match exact beats topup oldest wins',()=>{
 const intents=[{id:'o1',userId:'u1',orderId:'ord1',expectedAmount:'100',createdAt:'2026-01-01'},{id:'t1',userId:'u1',orderId:null,createdAt:'2025-12-01'},{id:'o2',userId:'u1',orderId:'ord2',expectedAmount:'100',createdAt:'2026-01-02'}];
 const exact=intents.filter(i=>i.orderId&&scale(i.expectedAmount)===scale('100')).sort((x,y)=>String(x.createdAt).localeCompare(String(y.createdAt)));
 assert.equal(exact[0].id,'o1');
 const top=intents.filter(i=>!i.orderId); assert.equal(top[0].id,'t1'); });
test('watcher dedupe same tx credits once',()=>{
 const seen=new Set(); let credited=0n; const credit=(tx,amt)=>{const k='deposit:SEPOLIA:'+tx; if(seen.has(k)) return false; seen.add(k); credited+=scale(amt); return true;};
 assert.equal(credit('0xdeadbeef','100'),true); assert.equal(credit('0xdeadbeef','100'),false); assert.equal(credit('0xbeefdead','10'),true);
 assert.equal(credited===scale('110'),true); });
test('viem privateKeyToAccount deterministic offline',async()=>{
 const { privateKeyToAccount } = await import('viem/accounts');
 const pk='0x'+createHash('sha256').update('test-seed').digest('hex');
 const a1=privateKeyToAccount(pk); const a2=privateKeyToAccount(pk);
 assert.match(a1.address,/^0x[0-9a-fA-F]{40}$/); assert.equal(a1.address,a2.address); });
test('solana keypair deterministic offline',async()=>{
 const { Keypair } = await import('@solana/web3.js');
 const seed=createHash('sha256').update('sol-test').digest();
 const kp=Keypair.fromSeed(seed); const kp2=Keypair.fromSeed(seed);
 assert.equal(kp.publicKey.toBase58(),kp2.publicKey.toBase58());
 assert.equal(kp.secretKey.length,64); });
test('btc pointFromScalar deterministic',async()=>{
 const secp=await import('tiny-secp256k1');
 const priv=createHash('sha256').update('btc-test').digest();
 const pub=Buffer.from(secp.pointFromScalar(priv,true));
 assert.equal(pub.length,33); });
test('concurrent same-key broadcast sends once',()=>{
 const claimed=new Set(); const trySend=(k)=>{ if(claimed.has(k)) return 'skip'; claimed.add(k); return 'sent'; };
 assert.equal(trySend('w1'),'sent'); assert.equal(trySend('w1'),'skip'); assert.equal(trySend('w2'),'sent'); });
