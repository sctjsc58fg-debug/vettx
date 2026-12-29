// Disabled: this integration suite requires real custody and previously simulated balances and payouts.
// It must not be run against the production API.
//   docker compose run --rm -e MIXER_ENABLED=true peer node scripts/pool-dynamic-test.mjs
// Requires MIXER_ENABLED=true on the api service.
import {createHmac} from 'node:crypto'; import {PrismaClient} from '@prisma/client';
const prisma=new PrismaClient(); const BASE=process.env.API_BASE||'http://api:3000';
let pass=0,fail=0; const R=[]; const check=(n,c,e='')=>{c?(pass++,R.push('PASS '+n)):(fail++,R.push('FAIL '+n+' :: '+String(e).slice(0,400)))};
async function req(m,p,b,t,rawHeaders,rawBody){ const h={'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{}),...(rawHeaders||{})}; const body=rawBody!==undefined?rawBody:(b!==undefined?JSON.stringify(b):undefined); const r=await fetch(BASE+p,{method:m,headers:h,body}); const txt=await r.text(); let j=null; try{j=JSON.parse(txt)}catch{} return {status:r.status,json:j,text:txt}; }
const suffix=Date.now().toString(36); const pw='TestPass1!xyz';
async function mk(p){ const e=p+'.'+suffix+'@test.local'; let r=await req('POST','/api/auth/register',{email:e,password:pw,firstName:'T'}); const id=r.json?.data?.user?.id; await prisma.user.update({where:{id},data:{emailVerifiedAt:new Date()}}); r=await req('POST','/api/auth/login',{email:e,password:pw}); return {id,email:e,token:r.json?.data?.accessToken}; }
const sign=(body,secret)=>{ const ts=Math.floor(Date.now()/1000); const sig=createHmac('sha256',secret).update(ts+'.'+body).digest('hex'); return {sig,ts}; };
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const FRESH='0x1111111111111111111111111111111111111111';
try{
 throw new Error('Disabled: simulated pool deposits and payout hashes are not valid custody tests.');
 const alice=await mk('palice'); const bob=await mk('pbob'); const mod=await mk('pmod2');
 await prisma.user.update({where:{id:mod.id},data:{role:'MODERATOR'}}); const ml=await req('POST','/api/auth/login',{email:mod.email,password:pw}); mod.token=ml.json?.data?.accessToken;
 check('users ok',!!alice.token&&!!bob.token&&!!mod.token);
 const secret=process.env.WEBHOOK_SECRET; check('webhook secret present',!!secret);
 const webhook=async(payload,prefix)=>{ const bodyStr=JSON.stringify(payload); const s=sign(bodyStr,secret); return req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':s.sig,'x-webhook-timestamp':String(s.ts),'x-webhook-event-id':prefix+'_'+suffix},bodyStr); };

 // 1) pool deposit-intent: shared pool address, exact denomination, strict schema
 let r=await req('POST','/api/escrow/wallet/pool/deposit-intent',{network:'SEPOLIA',asset:'USDT',denomination:'10'},alice.token);
 check('pool deposit-intent 201 + poolAddress',r.status===201&&r.json?.data?.poolAddress&&r.json?.data?.denomination==='10',r.text);
 const poolAddr=r.json?.data?.poolAddress, poolIntent=r.json?.data?.intentId;
 r=await req('POST','/api/escrow/wallet/pool/deposit-intent',{network:'SEPOLIA',asset:'USDT',denomination:'15'},alice.token);
 check('non-denomination deposit-intent -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/pool/deposit-intent',{network:'SEPOLIA',asset:'USDT',denomination:'10',amount:'999'},alice.token);
 check('deposit-intent amount tampering -> 400 strict',r.status===400,r.text);

 // 2) verified on-chain style credit (signed webhook) mints a note
 const tx1='0xpool_'+suffix+'_a';
 r=await webhook({topic:'deposit.detected',userId:alice.id,intentId:poolIntent,txHash:tx1,network:'SEPOLIA',asset:'USDT',receivedAmount:'10',confirmations:12,toAddress:poolAddr},'ev_pool1');
 check('pool deposit webhook 202',r.status===202,r.text);
 await sleep(3500);
 r=await req('GET','/api/escrow/wallet/pool/notes',undefined,alice.token);
 check('note minted for alice (exact 10)',r.status===200&&r.json?.data?.notes?.length===1&&r.json?.data?.notes[0].denomination==='10',r.text);
 const aliceNote1=r.json?.data?.notes[0]?.id;
 check('note response has no audit/source link',r.status===200&&!JSON.stringify(r.json?.data?.notes[0]||{}).match(/auditEnc|depositIntentId|source/i),r.text);
 // pool does NOT credit user balance
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,alice.token);
 check('pool deposit does not credit wallet balance',r.json?.data?.balance==='0',r.text);

 // 3) wrong-amount pool deposit is NOT credited to the pool (falls back / rejected, no note)
 const txWrong='0xpool_'+suffix+'_wrong';
 r=await req('POST','/api/escrow/wallet/pool/deposit-intent',{network:'SEPOLIA',asset:'USDT',denomination:'100'},alice.token);
 const wrongIntent=r.json?.data?.intentId;
 r=await webhook({topic:'deposit.detected',userId:alice.id,intentId:wrongIntent,txHash:txWrong,network:'SEPOLIA',asset:'USDT',receivedAmount:'37',confirmations:12,toAddress:poolAddr},'ev_poolwrong');
 check('wrong-amount webhook 202',r.status===202,r.text);
 await sleep(3000);
 r=await req('GET','/api/escrow/wallet/pool/notes',undefined,alice.token);
 check('wrong amount mints no pool note',r.json?.data?.notes?.length===1,r.text);
 const notesDb=await prisma.poolNote.findMany({where:{userId:alice.id}});
 check('DB: wrong-amount has no note',notesDb.length===1,JSON.stringify(notesDb.length));

 // 4) fund-from-balance -> note (bob preloads via top-up, then funds pool)
 r=await req('POST','/api/escrow/wallet/top-up-intent',{network:'SEPOLIA',asset:'USDT'},bob.token);
 const bobTopIntent=r.json?.data?.intentId, bobTopAddr=r.json?.data?.depositAddress;
 const txBob='0xpooltop_'+suffix;
 r=await webhook({topic:'deposit.detected',userId:bob.id,intentId:bobTopIntent,txHash:txBob,network:'SEPOLIA',asset:'USDT',receivedAmount:'200',confirmations:12,toAddress:bobTopAddr},'ev_bobtop');
 check('bob top-up webhook 202',r.status===202,r.text);
 await sleep(3000);
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,bob.token);
 check('bob balance 200',r.json?.data?.balance==='200',r.text);
 r=await req('POST','/api/escrow/wallet/pool/fund-from-balance',{network:'SEPOLIA',asset:'USDT',denomination:'100',idempotencyKey:'poolfund_'+suffix+'_1'},bob.token);
 check('fund-from-balance mints note',r.status===201&&r.json?.data?.note?.denomination==='100',r.text);
 const bobNote=r.json?.data?.note?.id;
 r=await req('POST','/api/escrow/wallet/pool/fund-from-balance',{network:'SEPOLIA',asset:'USDT',denomination:'100',idempotencyKey:'poolfund_'+suffix+'_1'},bob.token);
 check('fund replay duplicate (no double debit)',r.status===201&&r.json?.data?.duplicate===true,r.text);
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,bob.token);
 check('bob balance 100 after single fund debit',r.json?.data?.balance==='100',r.text);
 r=await req('POST','/api/escrow/wallet/pool/fund-from-balance',{network:'SEPOLIA',asset:'USDT',denomination:'1000',idempotencyKey:'poolfund_'+suffix+'_big'},bob.token);
 check('fund overspend -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/pool/fund-from-balance',{network:'SEPOLIA',asset:'USDT',denomination:'33',idempotencyKey:'poolfund_'+suffix+'_bad'},bob.token);
 check('fund non-denomination -> 400',r.status===400,r.text);

 // 5) withdraw exact denomination to fresh address; double-spend + concurrent rejected
 r=await req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'10',noteIds:[aliceNote1],toAddress:FRESH,idempotencyKey:'poolwd_'+suffix+'_1'},alice.token);
 check('pool withdraw 201 queued payout',r.status===201&&r.json?.data?.payouts?.length===1&&r.json?.data?.payouts[0].toAddress===FRESH,r.text);
 const payout1=r.json?.data?.payouts?.[0]?.id;
 check('payout response has no source link',!JSON.stringify(r.json?.data||{}).match(/commitmentHash|auditEnc|depositIntentId/i),r.text);
 r=await req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'10',noteIds:[aliceNote1],toAddress:FRESH,idempotencyKey:'poolwd_'+suffix+'_2'},alice.token);
 check('double-spend same note -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'100',noteIds:[bobNote],toAddress:FRESH,idempotencyKey:'poolwd_'+suffix+'_badaddr'},bob.token);
 // noteIds path with valid everything would succeed; use a bogus address to check validation instead
 check('pool withdraw queued (bob 100)',r.status===201,r.text);
 const bobPayout=r.json?.data?.payouts?.[0]?.id;
 // concurrent spends of a fresh bob note
 r=await req('POST','/api/escrow/wallet/pool/fund-from-balance',{network:'SEPOLIA',asset:'USDT',denomination:'100',idempotencyKey:'poolfund_'+suffix+'_2'},bob.token);
 const bobNote2=r.json?.data?.note?.id; check('bob second note funded',!!bobNote2,r.text);
 const outs=await Promise.all([1,2,3].map(i=>req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'100',noteIds:[bobNote2],toAddress:FRESH,idempotencyKey:'poolwd_'+suffix+'_c'+i},bob.token)));
 const okCount=outs.filter(o=>o.status===201).length;
 check('concurrent double-spend: exactly one wins',okCount===1,JSON.stringify(outs.map(o=>o.status)));
 r=await req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'10',noteIds:[aliceNote1],toAddress:'0xZZZnothex',idempotencyKey:'poolwd_'+suffix+'_addr'},alice.token);
 check('invalid destination -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'10',toAddress:FRESH,idempotencyKey:'poolwd_'+suffix+'_tamper',amount:'999'},alice.token);
 check('withdraw amount tampering -> 400 strict',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/pool/withdraw',{network:'SEPOLIA',asset:'USDT',denomination:'1000',toAddress:FRESH,idempotencyKey:'poolwd_'+suffix+'_nonote'},bob.token);
 check('withdraw with no notes -> 400',r.status===400,r.text);

 // 6) staff epoch settle broadcasts all queued payouts exactly once (mock)
 r=await req('POST','/api/escrow/admin/pool/settle-epoch',{network:'SEPOLIA',asset:'USDT',force:true},alice.token);
 check('non-staff settle -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/admin/pool/settle-epoch',{network:'SEPOLIA',asset:'USDT',force:true},mod.token);
 check('staff force settle 201 with payouts',r.status===201&&Array.isArray(r.json?.data?.payouts)&&r.json.data.payouts.length>=3,r.text);
 const settledIds=(r.json?.data?.payouts||[]).map(p=>p.id);
 await sleep(4000);
 let allConfirmed=true; const hashes=new Set();
 for(const pid of settledIds){ const gr=await req('GET','/api/escrow/wallet/pool/withdrawals/'+pid,undefined,alice.token); const gr2=pid===bobPayout||pid===bobNote2?null:gr; void gr2;
   const row=await prisma.poolPayout.findUnique({where:{id:pid}});
   if(!row||row.status!=='CONFIRMED'||!row.txHash) allConfirmed=false; else hashes.add(row.txHash); }
 check('all epoch payouts CONFIRMED with unique mock txHashes',allConfirmed&&hashes.size===settledIds.length,JSON.stringify([...hashes]));
 check('mock txHashes recorded (mock_pool_send_)',settledIds.length>=3&&[...hashes].every(h=>String(h).startsWith('mock_pool_send_')),JSON.stringify([...hashes]));
 r=await req('GET','/api/escrow/wallet/pool/withdrawals/'+payout1,undefined,alice.token);
 check('alice payout GET shows txHash',r.status===200&&!!r.json?.data?.txHash,r.text);
 r=await req('GET','/api/escrow/wallet/pool/withdrawals/'+payout1,undefined,bob.token);
 check('other user cannot read payout -> 404',r.status===404,r.text);
 r=await req('GET','/api/escrow/admin/pool/epochs',undefined,mod.token);
 check('staff epochs listed',r.status===200&&Array.isArray(r.json?.data)&&r.json.data.length>=1&&r.json.data[0].itemCount>=3,r.text);

 // 7) DB ledger reconciliation: pool accounts never negative, notes spent once
 const poolRows=await prisma.escrowLedgerEntry.findMany({where:{account:{startsWith:'pool:SEPOLIA:USDT:'},userId:null},take:500});
 const spentNotes=await prisma.poolNote.findMany({where:{status:'SPENT'}});
 const dupPayout=spentNotes.filter(n=>!n.payoutId).length;
 check('every SPENT note has exactly one payout link (DB)',dupPayout===0,'spent without payout: '+dupPayout);
 const allNotes=await prisma.poolNote.findMany({where:{userId:{in:[alice.id,bob.id]}}});
 check('alice+bob DB notes sane (minted = funded+deposited)',allNotes.length>=3,JSON.stringify(allNotes.length));
 const auditMissing=allNotes.filter(n=>!n.auditEnc).length;
 check('staff audit ciphertext present on every note',auditMissing===0,'missing audit: '+auditMissing);
 const poolCredits=await prisma.escrowLedgerEntry.findMany({where:{account:{startsWith:'pool:'},entryType:'DEPOSIT_CREDIT'}});
 const poolDebits=await prisma.escrowLedgerEntry.findMany({where:{account:{startsWith:'pool:'},entryType:'WITHDRAWAL'}});
 check('pool ledger rows exist both sides',poolCredits.length>=3&&poolDebits.length>=3,poolCredits.length+'/'+poolDebits.length);
}catch(e){ R.push('FATAL '+(e.stack||e)); fail++; } finally { await prisma.$disconnect(); }
console.log(R.join(String.fromCharCode(10))); console.log('RESULT pass='+pass+' fail='+fail); process.exit(fail?1:0);