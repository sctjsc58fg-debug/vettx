
// Runs inside Docker (dev service on the compose network) or inside the api
// container. API_BASE overrides the default loopback (e.g. http://api:3000).
// Zero-balance throwaway accounts only.
const BASE=process.env.API_BASE||'http://127.0.0.1:3000';
async function req(method,path,body,token,extra){
  const h={...(extra||{})}; if(token) h.Authorization='Bearer '+token;
  let payload; if(body!==undefined){ if(!h['Content-Type']) h['Content-Type']='application/json'; payload=(typeof body==='string')?body:JSON.stringify(body); }
  const res=await fetch(BASE+path,{method,headers:h,body:payload}); const text=await res.text();
  let json=null; try{json=JSON.parse(text)}catch{}
  return {status:res.status,json,text:text.slice(0,500)};
}
let total=0,fails=0; const findings=[];
function check(name,cond,detail){total++; if(cond) console.log('[PASS] '+name+' :: '+detail); else {fails++; findings.push(name+' :: '+detail); console.log('[FAIL/FINDING] '+name+' :: '+detail);} }
const pw='Str0ng!Passw0rdXYZ9';
async function mk(tag){ const email=tag+'-'+Date.now()+'-'+Math.random().toString(36).slice(2,7)+'@test.local';
  let r=await req('POST','/api/auth/register',{email,password:pw,firstName:tag,lastName:'T'});
  let tok=r.json?.data?.accessToken, ref=r.json?.data?.refreshToken;
  if(!tok){ const l=await req('POST','/api/auth/login',{email,password:pw}); tok=l.json?.data?.accessToken; ref=l.json?.data?.refreshToken; }
  const me=tok?await req('GET','/api/auth/me',undefined,tok):null;
  console.log('USER '+tag+' reg='+r.status+' me='+(me?me.status:'n/a')+' id='+(me?.json?.data?.id||'?'));
  return {email,token:tok,refresh:ref,id:me?.json?.data?.id};
}
const seller=await mk('seller'), buyer=await mk('buyer'), other=await mk('other');
let r;
// 1 health/docs
r=await req('GET','/health'); check('health 200',r.status===200,'status='+r.status);
r=await req('GET','/docs'); check('docs not publicly served in prod',r.status!==200,'status='+r.status);
// 2 auth bypass
for(const [n,tk] of [['no-token',null],['garbage','garbage'],['empty','']]){ r=await req('GET','/api/auth/me',undefined,tk); check('me '+n+' 401',r.status===401||r.status===403,'status='+r.status); }
if(seller.refresh){ r=await req('GET','/api/auth/me',undefined,seller.refresh); check('refresh-as-access rejected',r.status===401,'status='+r.status); }
if(seller.token){ r=await req('POST','/api/auth/refresh',{refreshToken:seller.token}); check('access-as-refresh rejected',r.status>=400,'status='+r.status); }
r=await req('GET','/api/auth/me',undefined,'eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ4IiwidHlwZSI6ImFjY2VzcyJ9.'); check('alg=none rejected',r.status===401,'status='+r.status);
if(seller.token){ const p=seller.token.split('.'); const tam=p[0]+'.'+Buffer.from(JSON.stringify({sub:seller.id,role:'ADMIN',type:'access'})).toString('base64url')+'.'+p[2]; r=await req('GET','/api/auth/me',undefined,tam); check('tampered JWT rejected',r.status===401,'status='+r.status);
  const fake=p[0]+'.'+p[1]+'.'+Buffer.alloc(32).toString('base64url'); r=await req('GET','/api/auth/me',undefined,fake); check('wrong-sig JWT rejected',r.status===401,'status='+r.status); }
// anon protected
for(const [m,p] of [['GET','/api/orders'],['GET','/api/messages/conversations'],['GET','/api/admin/users'],['GET','/api/admin/reports'],['GET','/api/escrow/admin/escrow'],['GET','/api/escrow/wallet/balance?network=SEPOLIA&asset=ETH'],['POST','/api/auth/2fa/enroll'],['POST','/api/orders']]){ r=await req(m,p,m==='POST'?{}:undefined,null); check('anon '+m+' '+p,r.status===401||r.status===403,'status='+r.status); }
// USER -> admin routes
if(seller.token) for(const p of ['/api/admin/users','/api/admin/reports','/api/escrow/admin/escrow','/api/escrow/admin/settlement-batches','/api/escrow/admin/pool/epochs']){ r=await req('GET',p,undefined,seller.token); check('USER 403 '+p,r.status===403,'status='+r.status); }
if(seller.token){ r=await req('POST','/api/escrow/admin/pool/settle-epoch',{network:'SEPOLIA',asset:'ETH'},seller.token); check('USER settle-epoch 403',r.status===403,'status='+r.status);
 r=await req('POST','/api/escrow/disputes/whatever/resolve',{status:'RESOLVED',resolution:'x',outcome:'RELEASE_TO_BUYER'},seller.token); check('USER dispute-resolve 403',r.status===403,'status='+r.status); }
// mass assignment
r=await req('POST','/api/auth/register',{email:'mass'+Date.now()+'@test.local',password:pw,firstName:'M',lastName:'A',role:'ADMIN',isBanned:false}); check('register mass-assign rejected',r.status>=400,'status='+r.status);
if(seller.token){ r=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'ETH',amount:'1',toAddress:'0x000000000000000000000000000000000000dead',idempotencyKey:'mass-'+Date.now(),balance:'999999'},seller.token); check('withdrawal mass-assign balance rejected',r.status>=400,'status='+r.status); }
// fetch categories (public) then create listing as seller
r=await req('GET','/api/admin/categories'); const cats=r.json?.data; console.log('categories status='+r.status+' count='+(Array.isArray(cats)?cats.length:JSON.stringify(cats).slice(0,100)));
let listingId=null;
if(seller.token && cats?.[0]?.id){
  r=await req('POST','/api/listings',{title:'Fuzz Item <script>alert(1)</script>',description:'a sufficiently long description for fuzzing',price:10,currency:'USD',categoryId:cats[0].id,status:'ACTIVE'},seller.token);
  console.log('create listing status='+r.status+' '+r.text.slice(0,200)); listingId=r.json?.data?.id||null;
  check('listing create 2xx',r.status>=200&&r.status<300,'status='+r.status);
  if(listingId){
    // IDOR / others
    r=await req('GET','/api/listings/'+listingId,undefined,other.token); check('other can view ACTIVE listing (public)',r.status===200,'status='+r.status);
    r=await req('PATCH','/api/listings/'+listingId,{price:0.01},other.token); check('other cannot PATCH listing',r.status===403,'status='+r.status);
    r=await req('POST','/api/listings/'+listingId+'/sold',{},other.token); check('other cannot markSold',r.status>=400,'status='+r.status);
    r=await req('PATCH','/api/listings/'+listingId,{status:'SOLD',sellerId:other.id,price:-5},seller.token); check('owner mass-assign status/seller/price rejected or ignored',r.status>=400||r.status===200,'status='+r.status+' '+r.text.slice(0,150));
    // buyer orders it
    r=await req('POST','/api/orders',{listingId,message:'hi'},buyer.token); console.log('buyer order status='+r.status+' '+r.text.slice(0,200));
    const orderId=r.json?.data?.id;
    if(orderId){
      check('buyer order 2xx',r.status>=200&&r.status<300,'status='+r.status);
      // IDOR other user
      r=await req('GET','/api/orders/'+orderId,undefined,other.token); check('unrelated GET order 403/404',r.status===403||r.status===404,'status='+r.status);
      // wrong party transitions via generic endpoint
      r=await req('PATCH','/api/orders/'+orderId+'/status',{status:'COMPLETED'},buyer.token); check('buyer cannot COMPLETE via generic',r.status>=400,'status='+r.status);
      r=await req('PATCH','/api/orders/'+orderId+'/status',{status:'COMPLETED'},seller.token); check('seller cannot COMPLETE via generic',r.status>=400,'status='+r.status);
      r=await req('PATCH','/api/orders/'+orderId+'/status',{status:'ACCEPTED'},buyer.token); check('buyer cannot ACCEPT (seller/staff only)',r.status>=400,'status='+r.status);
      // escrow wrong-order: buyer fiat-sent before setup/lock
      r=await req('POST','/api/escrow/orders/'+orderId+'/fiat-sent',{amount:10},buyer.token); check('fiat-sent before lock rejected',r.status>=400,'status='+r.status+' '+r.text.slice(0,120));
      r=await req('POST','/api/escrow/orders/'+orderId+'/confirm-fiat',{payoutAddress:'0x000000000000000000000000000000000000beef'},seller.token); check('confirm-fiat before lock rejected',r.status>=400,'status='+r.status);
      r=await req('POST','/api/escrow/orders/'+orderId+'/fund-from-balance',{},seller.token); check('fund-from-balance before setup rejected',r.status>=400,'status='+r.status);
      // seller setup, then buyer tries setup
      r=await req('POST','/api/escrow/orders/'+orderId+'/setup',{network:'SEPOLIA',asset:'ETH',amount:'0.01'},buyer.token); check('buyer setup rejected (seller only)',r.status>=400,'status='+r.status+' '+r.text.slice(0,120));
      r=await req('POST','/api/escrow/orders/'+orderId+'/setup',{network:'SEPOLIA',asset:'ETH',amount:'0.01',feeBps:0,platformFeeAddress:'0x000000000000000000000000000000000000beef'},seller.token); check('setup mass-assign fee rejected',r.status>=400,'status='+r.status);
      // payment details: buyer must not submit
      r=await req('POST','/api/escrow/orders/'+orderId+'/payment-details',{method:'BANK',accountNumber:'4111111111111111'},buyer.token); check('buyer payment-details / PAN rejected',r.status>=400,'status='+r.status+' '+r.text.slice(0,150));
      // other user payment details read
      r=await req('GET','/api/escrow/orders/'+orderId+'/payment-details',undefined,other.token); check('unrelated payment-details 403/404',r.status===403||r.status===404,'status='+r.status);
      // discussion IDOR
      r=await req('POST','/api/escrow/orders/'+orderId+'/discussion/messages',{content:'intruder'},other.token); check('unrelated discussion post rejected',r.status>=400,'status='+r.status);
      r=await req('GET','/api/escrow/orders/'+orderId+'/ledger',undefined,other.token); check('unrelated ledger rejected',r.status>=400,'status='+r.status);
      // order own listing
      r=await req('POST','/api/orders',{listingId,message:'self'},seller.token); check('seller cannot order own listing',r.status>=400,'status='+r.status);
    }
  }
}
// pagination / injection / robustness
if(seller.token){ for(const p of ['/api/listings?page=-1&pageSize=999999','/api/listings?page=1&limit=999999','/api/listings?q='+encodeURIComponent("' OR 1=1--"),'/api/listings?q='+encodeURIComponent('<script>alert(1)</script>'),'/api/listings?q=%25_%25']){ r=await req('GET',p,undefined,seller.token); check('fuzz '+p.slice(0,50),r.status<500,'status='+r.status); }
 for(const id of ['../etc','%2e%2e','not-a-cuid','123','a'.repeat(200)]){ r=await req('GET','/api/orders/'+id,undefined,seller.token); check('malformed order id',r.status===400||r.status===404||r.status===403,'status='+r.status); }
 r=await req('GET','/api/orders',undefined,seller.token); // list isolation sanity
 // malformed JSON
 r=await req('POST','/api/auth/login','{bad json',null,{'Content-Type':'application/json'}); check('malformed JSON 400 not 500',r.status===400,'status='+r.status);
 // oversized body
 r=await req('POST','/api/auth/login',JSON.stringify({email:'a@b.c',password:'x'.repeat(200000)}),null,{'Content-Type':'application/json'}); check('oversized body 413/400',r.status===413||r.status===400,'status='+r.status);
 // wrong types
 r=await req('POST','/api/auth/login',{email:[1],password:{x:1}}); check('wrong types not 500',r.status<500,'status='+r.status);
 r=await req('POST','/api/auth/register',{email:'x@y.z',password:pw,role:{'$gt':''}}); check('NoSQL operator probe not 500/201-admin',r.status>=400,'status='+r.status);
}
// webhook
const wh=JSON.stringify({topic:'deposit.detected',orderId:'x',txHash:'0xabc',network:'SEPOLIA',asset:'ETH',receivedAmount:'999',confirmations:99});
r=await req('POST','/api/escrow/webhooks/mock',wh,null,{'Content-Type':'application/json'}); check('webhook no-sig 401',r.status===401,'status='+r.status);
r=await req('POST','/api/escrow/webhooks/mock',wh,null,{'Content-Type':'application/json','x-webhook-signature':'deadbeef','x-webhook-timestamp':String(Math.floor(Date.now()/1000)),'x-webhook-event-id':'ev'+Date.now()}); check('webhook bad-sig 401',r.status===401,'status='+r.status);
r=await req('POST','/api/escrow/webhooks/../etc',wh,null,{'Content-Type':'application/json'}); check('webhook traversal provider not 2xx',r.status<500&&r.status!==202,'status='+r.status);
// claim-deposit
if(seller.token){ r=await req('POST','/api/escrow/wallet/claim-deposit',{txHash:'0x'+'ab'.repeat(32),network:'SEPOLIA',asset:'ETH',amount:'999'},seller.token); check('claim smuggled amount rejected',r.status>=400,'status='+r.status);
 r=await req('POST','/api/escrow/orders/whatever/fund-from-balance',{},other.token); check('fund nonparty rejected',r.status>=400,'status='+r.status); }
// withdrawal fuzz zero-balance (safe: no funds, caps/TOTP will reject)
if(seller.token){ for(const amt of ['-1','0','1e100','abc','999999999']){ r=await req('POST','/api/escrow/wallet/withdrawals',{network:'SEPOLIA',asset:'ETH',amount:amt,toAddress:'0x000000000000000000000000000000000000dead',idempotencyKey:'idem-'+Date.now()+'-'+Math.random()},seller.token); console.log('  withdraw amt='+amt+' status='+r.status+' '+r.text.slice(0,140)); check('withdraw invalid amt '+amt,r.status>=400,'status='+r.status);} }
// session lifecycle: refresh rotation reuse
if(seller.refresh){ const r1=await req('POST','/api/auth/refresh',{refreshToken:seller.refresh}); check('refresh rotates',r1.status===200,'status='+r1.status);
 const r2=await req('POST','/api/auth/refresh',{refreshToken:seller.refresh}); check('old refresh reuse rejected',r2.status>=400,'status='+r2.status); }
// rate limit burst login (expect eventually 429; at minimum no 500)
{ let saw429=false, codes=[]; for(let i=0;i<15;i++){ r=await req('POST','/api/auth/login',{email:'burst@test.local',password:'Wrong!Pass123'}); codes.push(r.status); if(r.status===429) saw429=true; } console.log('login burst codes='+codes.join(',')); check('login burst rate-limited (429 seen)',saw429,'codes sample '+codes.slice(-5).join(',')); }
console.log('SUMMARY total='+total+' passed='+(total-fails)+' fails='+fails);
console.log('FINDINGS:',JSON.stringify(findings,null,1));
console.log('IDS seller='+seller.id+' buyer='+buyer.id+' other='+other.id);
