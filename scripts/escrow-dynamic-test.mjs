
// Dynamic suite intentionally disabled until real, audited on-chain escrow custody exists.
import {createHmac,createHash,randomBytes} from 'node:crypto'; import {PrismaClient} from '@prisma/client'; import {totpCodeAt} from '../dist/utils/totp.js';
const prisma=new PrismaClient(); const BASE=process.env.API_BASE||'http://api:3000';
let pass=0,fail=0; const R=[]; const check=(n,c,e='')=>{c?(pass++,R.push('PASS '+n)):(fail++,R.push('FAIL '+n+' :: '+String(e).slice(0,400)))};
async function req(m,p,b,t,rawHeaders,rawBody){ const h={'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{}),...(rawHeaders||{})}; const body=rawBody!==undefined?rawBody:(b!==undefined?JSON.stringify(b):undefined); const r=await fetch(BASE+p,{method:m,headers:h,body}); const txt=await r.text(); let j=null; try{j=JSON.parse(txt)}catch{} return {status:r.status,json:j,text:txt}; }
const suffix=Date.now().toString(36); const pw='TestPass1!xyz';
const mk=async(p)=>{ const e=p+'.'+suffix+'@test.local'; let r=await req('POST','/api/auth/register',{email:e,password:pw,firstName:'T'}); const id=r.json?.data?.user?.id; await prisma.user.update({where:{id},data:{emailVerifiedAt:new Date()}}); r=await req('POST','/api/auth/login',{email:e,password:pw}); return {id,email:e,token:r.json?.data?.accessToken}; };
const sign=(body,secret)=>{ const ts=Math.floor(Date.now()/1000); const sig=createHmac('sha256',secret).update(ts+'.'+body).digest('hex'); return {sig,ts}; };
try{
 throw new Error('Disabled: no deployed escrow contract exists; this suite must not fake crypto locking, release, or fiat settlement.');
 const buyer=await mk('buyer'); const seller=await mk('seller'); const outsider=await mk('outsider');
 check('users registered+verified+login',!!buyer.token&&!!seller.token);
 // moderator user via DB role bump
 const mod=await mk('mod'); await prisma.user.update({where:{id:mod.id},data:{role:'MODERATOR'}}); const ml=await req('POST','/api/auth/login',{email:mod.email,password:pw}); mod.token=ml.json?.data?.accessToken;
 let cats=await req('GET','/api/admin/categories'); let catId=cats.json?.data?.[0]?.id;
 if(!catId){ const a=await req('POST','/api/auth/login',{email:process.env.SEED_ADMIN_EMAIL,password:process.env.SEED_ADMIN_PASSWORD}); const at=a.json?.data?.accessToken; const cr=await req('POST','/api/admin/categories',{name:'Escrow Test '+suffix,slug:'escrow-'+suffix},at); catId=cr.json?.data?.id; check('create category',!!catId,cr.text); }
 let lst=await req('POST','/api/listings',{title:'Escrow USDT listing',description:'Escrow dynamic test listing description.',price:100,currency:'USD',asset:'USDT',minAmount:1,maxAmount:1000,categoryId:catId,status:'ACTIVE'},seller.token);
 const listingId=lst.json?.data?.id; check('listing ACTIVE',lst.status===201&&!!listingId,lst.text);
 let ord=await req('POST','/api/orders',{listingId,message:'interested'},buyer.token); const orderId=ord.json?.data?.id; check('order INTEREST',ord.status===201&&!!orderId,ord.text);
 let r=await req('PATCH','/api/orders/'+orderId+'/status',{status:'ACCEPTED'},seller.token); check('seller ACCEPTED',r.status===200,r.text);
 // buyer TOTP enrollment + step-up gated payout preregistration
 const enr=await req('POST','/api/auth/2fa/enroll',{},buyer.token); const bSecret=enr.json?.data?.secret;
 const bStep=Math.floor(Date.now()/1000/30);
 const conf=await req('POST','/api/auth/2fa/confirm',{code:totpCodeAt(bSecret,bStep*30)},buyer.token); check('buyer TOTP enabled',conf.status===200,conf.text);
 let step=bStep; const bu=await prisma.user.findUniqueOrThrow({where:{id:buyer.id},select:{totpLastStep:true}});
 if(bu.totpLastStep!==null&&BigInt(step)<=bu.totpLastStep) step=Number(bu.totpLastStep)+1;
 const waitMs=step*30000-Date.now()+250; if(waitMs>0) await new Promise(res=>setTimeout(res,waitMs));
 const bCode=totpCodeAt(bSecret,step*30);
 r=await req('POST','/api/escrow/payout-address',{network:'TRON',asset:'USDT',address:'mock_Tbuyercustom01',totpCode:bCode},buyer.token); check('buyer payout preregistered',r.status===201,r.text);
 // outsider deposit-address IDOR sanity: outsider can get OWN but not read order flow
 r=await req('POST','/api/escrow/orders/'+orderId+'/setup',{network:'TRON',asset:'USDT',amount:'100',payoutAddress:'mock_Tbuyercustom01'},outsider.token); check('outsider setup -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/setup',{network:'TRON',asset:'USDT',amount:'100',payoutAddress:'mock_Tbuyercustom01'},seller.token); check('setup -> AWAITING_DEPOSIT (P2P, no bank gate)',r.status===200&&r.json?.data?.status==='AWAITING_DEPOSIT'&&!!r.json?.data?.intentId,r.text); const setupIntentId=r.json?.data?.intentId, setupAddr=r.json?.data?.depositAddress;
 // discussion auto-created at payment-details step
 r=await req('POST','/api/escrow/orders/'+orderId+'/discussion',{},buyer.token); check('discussion create-if-missing (own UUID)',r.status===201&&!!r.json?.data?.discussionId,r.text);
 const discId=r.json?.data?.discussionId;
 r=await req('POST','/api/escrow/orders/'+orderId+'/discussion/messages',{content:'Hello, ready when you are'},seller.token); check('seller posts discussion',r.status===201,r.text);
 r=await req('GET','/api/escrow/orders/'+orderId+'/discussion/messages?page=1&limit=10',undefined,outsider.token); check('outsider discussion read -> 403',r.status===403,r.text);
 r=await req('GET','/api/escrow/orders/'+orderId+'/discussion/messages?page=1&limit=10',undefined,mod.token); check('moderator pre-dispute -> 403',r.status===403,r.text);
 // P2P model: NO bank details collected/submitted to the platform at all.
 r=await req('POST','/api/escrow/orders/'+orderId+'/payment-details',{method:'BANK_TRANSFER',accountHolder:'Seller E',bankName:'TestBank',accountNumber:'1234567890',currency:'USD'},seller.token); check('P2P: seller payment-details rejected (fiat off-platform) -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/payment-details',{method:'BANK_TRANSFER',accountHolder:'Seller E',bankName:'TestBank',accountNumber:'1234567890',currency:'USD'},buyer.token); check('P2P: buyer payment-details rejected -> 400',r.status===400,r.text);
 r=await req('GET','/api/escrow/orders/'+orderId+'/payment-details',undefined,buyer.token); check('P2P: no payment details stored -> 404',r.status===404,r.text);
 r=await req('GET','/api/escrow/orders/'+orderId+'/payment-details',undefined,outsider.token); check('outsider payment-details -> 403/404',r.status===403||r.status===404,r.text);
 // confirm = harmless ack returning escrow terms (already AWAITING_DEPOSIT)
 r=await req('POST','/api/escrow/orders/'+orderId+'/payment-details/confirm',{},buyer.token); check('P2P confirm ack -> AWAITING_DEPOSIT + amount 100',r.status===200&&r.json?.data?.status==='AWAITING_DEPOSIT'&&r.json?.data?.expectedAmount==='100',r.text);
 const depAddr=setupAddr, intentId=setupIntentId;
 // deposit-address endpoint deterministic
 r=await req('POST','/api/escrow/deposit-address',{network:'TRON',asset:'USDT'},seller.token); check('deposit-address deterministic same',r.status===200&&r.json?.data?.address===depAddr,r.text);
 // unsigned webhook -> 401
 const payload={topic:'deposit.detected',orderId,txHash:'tx_unsigned_'+suffix,network:'TRON',asset:'USDT',receivedAmount:'100',confirmations:19,toAddress:depAddr};
 r=await req('POST','/api/escrow/webhooks/mock',payload,null,{}); check('unsigned webhook -> 401',r.status===401,r.text);
 const secret=process.env.WEBHOOK_SECRET; check('WEBHOOK_SECRET present in container',!!secret);
 // forged signature
 let bodyStr=JSON.stringify(payload); let s1=sign(bodyStr,'wrong-secret'); r=await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':s1.sig,'x-webhook-timestamp':String(s1.ts),'x-webhook-event-id':'ev_forged_'+suffix},bodyStr); check('forged webhook -> 401',r.status===401,r.text);
 // stale timestamp (replay)
 let oldTs=Math.floor(Date.now()/1000)-3600; let sigOld=createHmac('sha256',secret).update(oldTs+'.'+bodyStr).digest('hex'); r=await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':sigOld,'x-webhook-timestamp':String(oldTs),'x-webhook-event-id':'ev_stale_'+suffix},bodyStr); check('stale/replayed webhook -> 401',r.status===401,r.text);
 // valid signed -> 202 then job locks
 let s2=sign(bodyStr,secret); r=await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':s2.sig,'x-webhook-timestamp':String(s2.ts),'x-webhook-event-id':'ev_ok_'+suffix},bodyStr); check('valid webhook -> 202',r.status===202,r.text);
 // replay same event-id+sig (fresh ts would differ; same delivery dedupe)
 let s3=sign(bodyStr,secret); r=await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':s3.sig,'x-webhook-timestamp':String(s3.ts),'x-webhook-event-id':'ev_ok_'+suffix},bodyStr); check('replayed event-id -> 202 duplicate (idempotent)',r.status===202,r.text);
 await new Promise(res=>setTimeout(res,3500));
 r=await req('GET','/api/orders/'+orderId,undefined,buyer.token); check('after webhook job CRYPTO_LOCKED',r.json?.data?.status==='CRYPTO_LOCKED',r.text);
 r=await req('GET','/api/escrow/orders/'+orderId+'/ledger?page=1&limit=20',undefined,buyer.token); check('ledger deposit+lock entries',r.status===200&&r.json?.data?.length>=2,r.text);
 // fiat sent by buyer only after lock
 r=await req('POST','/api/escrow/orders/'+orderId+'/fiat-sent',{amount:100,reference:'wire-1',proofHash:'abc123'},seller.token); check('seller mark fiat -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/fiat-sent',{amount:100,reference:'wire-1',proofHash:'abc123'},buyer.token); check('buyer fiat-sent -> FIAT_SENT',r.status===200&&r.json?.data?.status==='FIAT_SENT',r.text);
 // double release attempt by buyer
 r=await req('POST','/api/escrow/orders/'+orderId+'/confirm-fiat',{payoutAddress:'mock_Tbuyercustom01'},buyer.token); check('buyer confirm-fiat/release -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/confirm-fiat',{payoutAddress:'mock_0xattacker'},seller.token); check('wrong payout address -> 400',r.status===400,r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/confirm-fiat',{payoutAddress:'mock_Tbuyercustom01'},seller.token); check('seller confirm -> RELEASED/COMPLETED internally',r.status===200&&['RELEASED','COMPLETED'].includes(r.json?.data?.status),r.text);
 r=await req('POST','/api/escrow/orders/'+orderId+'/confirm-fiat',{payoutAddress:'mock_Tbuyercustom01'},seller.token); check('double-release -> 400',r.status===400,r.text);
 const sl=await prisma.listing.findUnique({where:{id:listingId}}); check('listing SOLD only on release',sl?.status==='SOLD',JSON.stringify(sl));
 r=await req('GET','/api/escrow/orders/'+orderId+'/ledger?page=1&limit=20',undefined,outsider.token); check('outsider ledger -> 403',r.status===403,r.text);
 const pdCheck=await req('GET','/api/escrow/orders/'+orderId+'/payment-details',undefined,buyer.token); check('P2P: no payment details on platform after completion (404)',pdCheck.status===404,pdCheck.text);
 // --- dispute + moderator break-glass on second order ---
 let o2=await req('POST','/api/orders',{listingId:(await (async()=>{let l2=await req('POST','/api/listings',{title:'Dispute listing two',description:'Second listing for dispute flow test.',price:50,currency:'USD',asset:'USDT',categoryId:catId,status:'ACTIVE'},seller.token); return l2.json?.data?.id;})())},buyer.token);
 const order2=o2.json?.data?.id; check('order2 created',!!order2,o2.text);
 await req('PATCH','/api/orders/'+order2+'/status',{status:'ACCEPTED'},seller.token);
 await req('POST','/api/escrow/orders/'+order2+'/setup',{network:'TRON',asset:'USDT',amount:'50',payoutAddress:'mock_Tbuyercustom01'},seller.token);
 await req('POST','/api/escrow/orders/'+order2+'/discussion',{},buyer.token);
 await req('POST','/api/escrow/orders/'+order2+'/discussion/messages',{content:'dispute context message'},buyer.token);
 r=await req('POST','/api/escrow/orders/'+order2+'/disputes',{reason:'Seller unresponsive'},buyer.token); check('open dispute',r.status===201,r.text); const disputeId=r.json?.data?.id;
 r=await req('GET','/api/escrow/orders/'+order2+'/discussion/messages?page=1&limit=10',undefined,mod.token); check('moderator after dispute -> 200 (break-glass logged)',r.status===200&&r.json?.data?.length>=1,r.text);
 const logs=await prisma.discussionAccessLog.count({where:{orderId:order2}}); check('moderator access logged in DB',logs>=1,'logs='+logs);
 r=await req('POST','/api/escrow/disputes/'+disputeId+'/resolve',{status:'REJECTED',resolution:'Insufficient evidence'},buyer.token); check('non-staff resolve -> 403',r.status===403,r.text);
 r=await req('POST','/api/escrow/disputes/'+disputeId+'/resolve',{status:'RESOLVED',resolution:'Resolved by staff'},mod.token); check('staff resolve dispute',r.status===200,r.text);
 // underpay + wrong network on third order (quick ledger/status asserts via webhook jobs)
 let l3=await req('POST','/api/listings',{title:'Underpay listing three',description:'Third listing underpayment test.',price:10,currency:'USD',asset:'USDT',categoryId:catId,status:'ACTIVE'},seller.token);
 let o3=await req('POST','/api/orders',{listingId:l3.json?.data?.id},buyer.token); const order3=o3.json?.data?.id;
 await req('PATCH','/api/orders/'+order3+'/status',{status:'ACCEPTED'},seller.token);
 let cf3=await req('POST','/api/escrow/orders/'+order3+'/setup',{network:'TRON',asset:'USDT',amount:'10',payoutAddress:'mock_Tbuyercustom01'},seller.token); check('order3 setup -> AWAITING_DEPOSIT + intent',cf3.status===200&&!!cf3.json?.data?.intentId,cf3.text);
 const pU={topic:'deposit.detected',orderId:order3,txHash:'tx_under_'+suffix,network:'TRON',asset:'USDT',receivedAmount:'5',confirmations:19,toAddress:cf3.json?.data?.depositAddress};
 bodyStr=JSON.stringify(pU); let su=sign(bodyStr,secret); await req('POST','/api/escrow/webhooks/mock',undefined,null,{'x-webhook-signature':su.sig,'x-webhook-timestamp':String(su.ts),'x-webhook-event-id':'ev_under_'+suffix},bodyStr);
 await new Promise(res=>setTimeout(res,3500));
 r=await req('GET','/api/escrow/deposit-intents/'+cf3.json?.data?.intentId,undefined,seller.token); check('underpay -> UNDERPAID (not credited/locked)',r.json?.data?.status==='UNDERPAID',r.text);
 // cleanup
 await prisma.discussionAccessLog.deleteMany({where:{orderId:{in:[orderId,order2,order3]}}});
 await prisma.order.deleteMany({where:{buyerId:buyer.id}}); await prisma.listing.deleteMany({where:{sellerId:seller.id}});
 await prisma.user.deleteMany({where:{id:{in:[buyer.id,seller.id,outsider.id,mod.id]}}});
}catch(e){fail++;R.push('EXCEPTION '+e.message+' '+(e.stack||'').slice(0,600));}
finally{console.log(R.join('\n'));console.log('---');console.log('PASS '+pass+' FAIL '+fail);await prisma.$disconnect();process.exit(fail===0?0:1);}
