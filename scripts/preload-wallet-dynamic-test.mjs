
// Disabled: this suite credits balances from fabricated webhook amounts and settles with fake hashes.
import {createHmac,randomBytes} from 'node:crypto'; import {PrismaClient} from '@prisma/client'; import {totpCodeAt} from '../dist/utils/totp.js';
const prisma=new PrismaClient(); const BASE=process.env.API_BASE||'http://api:3000';
let pass=0,fail=0; const R=[]; const check=(n,c,e='')=>{c?(pass++,R.push('PASS '+n)):(fail++,R.push('FAIL '+n+' :: '+String(e).slice(0,400)))};
async function req(m,p,b,t,rawHeaders,rawBody){ const h={'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{}),...(rawHeaders||{})}; const body=rawBody!==undefined?rawBody:(b!==undefined?JSON.stringify(b):undefined); const r=await fetch(BASE+p,{method:m,headers:h,body}); const txt=await r.text(); let j=null; try{j=JSON.parse(txt)}catch{} return {status:r.status,json:j,text:txt}; }
const suffix=Date.now().toString(36); const pw='TestPass1!xyz';
async function mk(p){ const e=p+'.'+suffix+'@test.local'; let r=await req('POST','/api/auth/register',{email:e,password:pw,firstName:'T'}); const id=r.json?.data?.user?.id; await prisma.user.update({where:{id},data:{emailVerifiedAt:new Date()}}); r=await req('POST','/api/auth/login',{email:e,password:pw}); return {id,email:e,token:r.json?.data?.accessToken}; }
const sign=(body,secret)=>{ const ts=Math.floor(Date.now()/1000); const sig=createHmac('sha256',secret).update(ts+'.'+body).digest('hex'); return {sig,ts}; };
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
async function enroll(user){ const e=await req('POST','/api/auth/2fa/enroll',{},user.token); const secret=e.json?.data?.secret; const step=Math.floor(Date.now()/1000/30); const c=await req('POST','/api/auth/2fa/confirm',{code:totpCodeAt(secret,step*30)},user.token); check('TOTP enabled for '+user.email,e.status===200&&c.status===200,c.text); return secret; }
// Test-only helper: rewind totpLastStep to the previous step so a real current-step
// TOTP code is accepted without sleeping 30s between every money-moving request.
async function totpFor(user,secret){ const step=Math.floor(Date.now()/1000/30); await prisma.user.update({where:{id:user.id},data:{totpLastStep:BigInt(step-1)}}); return totpCodeAt(secret,step*30); }
try{
 throw new Error('Disabled: fabricated webhook credits and simulated settlement are not real deposit or custody tests.');
 const seller=await mk('pseller'); const buyer=await mk('pbuyer'); const outsider=await mk('poutsider');
 const mod=await mk('pmod'); await prisma.user.update({where:{id:mod.id},data:{role:'MODERATOR'}}); const ml=await req('POST','/api/auth/login',{email:mod.email,password:pw}); mod.token=ml.json?.data?.accessToken;
 check('users ok',!!seller.token&&!!buyer.token&&!!mod.token);
 const sellerSecret=await enroll(seller); const buyerSecret=await enroll(buyer);
 // 1) seller preloads BEFORE any order/listing
 let r=await req('POST','/api/escrow/wallet/top-up-intent',{network:'SEPOLIA',asset:'USDT'},seller.token);
 check('top-up intent before any order (201)',r.status===201&&r.json?.data?.intentId&&r.json?.data?.depositAddress,r.text);
 const topAddr=r.json?.data?.depositAddress, topIntent=r.json?.data?.intentId;
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,seller.token); check('initial balance 0',r.status===200&&r.json?.data?.balance==='0',r.text);
 // outsider cannot use seller intent (claim is txhash+ownership bound in real mode; mock webhook userId must match)
 // 2) signed top-up webhook credits balance (no orderId)
 const secret=process.env.WEBHOOK_SECRET; check('webhook secret present',!!secret);
 const tx1='0xtopup_'+suffix+'_a';
 const payload={topic:'deposit.detected',userId:seller.id,intentId:topIntent,txHash:tx1,network:'SEPOLIA',asset:'USDT',receivedAmount:'500',confirmations:12,toAddress:topAddr};
 let bodyStr=JSON.stringify(payload); let s1=sign(bodyStr,secret);
 r=await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':s1.sig,'x-webhook-timestamp':String(s1.ts),'x-webhook-event-id':'ev_top1_'+suffix},bodyStr); check('top-up webhook 202',r.status===202,r.text);
 await sleep(3500);
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,seller.token); check('balance credited 500',r.status===200&&r.json?.data?.balance==='500',r.text);
 // double-credit: replay same tx via new event-id
 let s2=sign(bodyStr,secret); r=await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':s2.sig,'x-webhook-timestamp':String(s2.ts),'x-webhook-event-id':'ev_top2_'+suffix},bodyStr); check('replayed tx new event 202',r.status===202,r.text);
 await sleep(3000);
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,seller.token); check('double-credit prevented (still 500)',r.status===200&&r.json?.data?.balance==='500',r.text);
 // 3) listing + order, fund from preloaded balance instead of on-the-spot deposit
 let cats=await req('GET','/api/admin/categories'); let catId=cats.json?.data?.[0]?.id;
 if(!catId){ const a=await req('POST','/api/auth/login',{email:process.env.SEED_ADMIN_EMAIL,password:process.env.SEED_ADMIN_PASSWORD}); const at=a.json?.data?.accessToken; const cr=await req('POST','/api/admin/categories',{name:'Preload Test '+suffix,slug:'preload-'+suffix},at); catId=cr.json?.data?.id; }
 let lst=await req('POST','/api/listings',{title:'Preload listing',description:'Preload dynamic test listing description.',price:100,currency:'USD',asset:'USDT',minAmount:1,maxAmount:1000,categoryId:catId,status:'ACTIVE'},seller.token);
 const listingId=lst.json?.data?.id; check('listing created',!!listingId,lst.text);
 let ord=await req('POST','/api/orders',{listingId,message:'interested'},buyer.token); const orderId=ord.json?.data?.id; check('order created',!!orderId,ord.text);
 await req('PATCH','/api/orders/'+orderId+'/status',{status:'ACCEPTED'},seller.token);
 r=await req('POST','/api/escrow/payout-address',{network:'SEPOLIA',asset:'USDT',address:'0xBuyerPreload00000000000000000000000001',totpCode:await totpFor(buyer,buyerSecret)},buyer.token); check('buyer payout preregistered',r.status===201,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/setup',{network:'SEPOLIA',asset:'USDT',amount:'200',payoutAddress:'0xBuyerPreload00000000000000000000000001'},seller.token); check('setup SEPOLIA 200 -> AWAITING_DEPOSIT (P2P)',r.status===200&&r.json?.data?.status==='AWAITING_DEPOSIT',r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/payment-details',{method:'BANK_TRANSFER',accountHolder:'Seller P',bankName:'TestBank',accountNumber:'9876543210',currency:'USD'},seller.token); check('P2P payment-details rejected -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/payment-details/confirm',{},buyer.token); check('P2P confirm ack (already AWAITING_DEPOSIT)',r.status===200&&r.json?.data?.status==='AWAITING_DEPOSIT',r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/fund-from-balance',{},buyer.token); check('buyer fund-from-balance -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/fund-from-balance',{},seller.token); check('seller fund-from-balance -> CRYPTO_LOCKED',r.status===200&&r.json?.data?.status==='CRYPTO_LOCKED',r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/fund-from-balance',{},seller.token); check('double fund-from-balance -> 400',r.status===400,r.text);
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,seller.token); check('balance after lock 300',r.status===200&&r.json?.data?.balance==='300',r.text);
 // 4) withdrawals: idempotent, overspend, concurrent-ish replay
 const widKey='wd_'+suffix+'_001';
 r=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'USDT',amount:'100',toAddress:'0xSellerExternal000000000000000000001',idempotencyKey:widKey,totpCode:await totpFor(seller,sellerSecret)},seller.token); check('withdrawal 100 created',r.status===201&&!!r.json?.data?.withdrawal?.id,r.text);
 const wid1=r.json?.data?.withdrawal?.id;
 r=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'USDT',amount:'100',toAddress:'0xSellerExternal000000000000000000001',idempotencyKey:widKey,totpCode:await totpFor(seller,sellerSecret)},seller.token); check('same idempotencyKey replay duplicate',r.status===201&&r.json?.data?.duplicate===true,r.text);
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,seller.token); check('balance after single debit 200',r.status===200&&r.json?.data?.balance==='200',r.text);
 const cTotp=await totpFor(seller,sellerSecret);
 const outs=await Promise.all([1,2,3].map(i=>req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'USDT',amount:'150',toAddress:'0xSellerExternal000000000000000000001',idempotencyKey:'wd_'+suffix+'_c'+i,totpCode:cTotp},seller.token)));
 const oks=outs.filter(o=>o.status===201).length; const wids=outs.filter(o=>o.status===201).map(o=>o.json?.data?.withdrawal?.id).filter(Boolean);
 check('concurrent overspend: at most one 150 succeeds (balance 200)',oks<=1,JSON.stringify(outs.map(o=>o.status)));
 r=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'USDT',amount:'99999',toAddress:'0xSellerExternal000000000000000000001',idempotencyKey:'wd_'+suffix+'_big',totpCode:await totpFor(seller,sellerSecret)},seller.token); check('overspend -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'USDT',amount:'10',toAddress:'0xSellerExternal000000000000000000001',idempotencyKey:'wd_'+suffix+'_001'},outsider.token); check('outsider withdrawal no balance -> 400',r.status===400,r.text);
 // second withdrawal from seller for batch (small)
 r=await req('GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=USDT',undefined,seller.token); const balNow=parseFloat(r.json?.data?.balance||'0');
 let wid2=null; if(balNow>=10){ const wr=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'USDT',amount:'10',toAddress:'0xSellerExternal000000000000000000001',idempotencyKey:'wd_'+suffix+'_002',totpCode:await totpFor(seller,sellerSecret)},seller.token); wid2=wr.json?.data?.withdrawal?.id; check('second withdrawal for batch',!!wid2,wr.text); }
 // 5) transparent batch settlement by moderator
 const batchIds=[wid1,wid2].filter(Boolean);
 r=await req('POST','/api/escrow/admin/settlement-batches',{network:'SEPOLIA',asset:'USDT',withdrawalIds:batchIds,memo:'test batch '+suffix},seller.token); check('non-staff batch -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/admin/settlement-batches',{network:'SEPOLIA',asset:'USDT',withdrawalIds:batchIds,memo:'test batch '+suffix},mod.token); check('staff batch SETTLED',r.status===201&&r.json?.data?.status==='SETTLED'&&r.json?.data?.payoutTxHash,r.text);
 r=await req('POST','/api/escrow/admin/settlement-batches',{network:'SEPOLIA',asset:'USDT',withdrawalIds:batchIds},mod.token); check('re-settle same withdrawals -> 400 (once only)',r.status===400,r.text);
 r=await req('GET','/api/escrow/admin/settlement-batches',undefined,mod.token); check('batches listed auditable',r.status===200&&Array.isArray(r.json?.data)&&r.json.data.length>=1,r.text);
 // 6) browser claim endpoint exists, fails closed in mock mode (never trusts payload)
 r=await req('POST','/api/escrow/wallet/claim-deposit',{txHash:tx1,network:'SEPOLIA',asset:'USDT'},seller.token); check('mock-mode browser claim -> 400 fail-closed',r.status===400,r.text);
 r=await req('POST','/api/escrow/wallet/claim-deposit',{txHash:tx1,network:'SEPOLIA',asset:'USDT',amount:'999'},seller.token); check('claim with amount field -> 400 strict',r.status===400,r.text);
 const wrows=await prisma.withdrawal.findMany({where:{userId:seller.id}}); check('DB withdrawals match (no double debit rows)',wrows.length>=1&&new Set(wrows.map(w=>w.idempotencyKey)).size===wrows.length,JSON.stringify(wrows.map(w=>w.idempotencyKey)));
}catch(e){ R.push('FATAL '+(e.stack||e)); fail++; } finally { await prisma.$disconnect(); }
console.log(R.join(String.fromCharCode(10))); console.log('RESULT pass='+pass+' fail='+fail); process.exit(fail?1:0);
