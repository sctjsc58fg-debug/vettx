
// Comprehensive fuzz vs live API (run inside Docker network or host loopback).
// Creates throwaway users via DB-verified email (Prisma inside container if available, else login-attempt mode).
const BASE=process.env.API_BASE||'http://127.0.0.1:3000';
let pass=0,fail=0; const findings=[]; const f500=[];
function check(name,cond,extra=''){ if(cond){pass++;} else {fail++; findings.push(name+' :: '+String(extra).slice(0,400)); console.log('FAIL',name,String(extra).slice(0,300));} }
const LEAK=/passwordHash|argon2|\$2[aby]\$|PrismaClient|ECONNREFUSED|SELECT \*|pg_trgm|stack:|<anonymous>|at Object\.|node_modules|Error:\s/i;
async function req(method,path,{body,token,headers={},raw}={}){
  const h={...headers}; if(token) h.Authorization='Bearer '+token;
  let payload; if(raw!==undefined) payload=raw; else if(body!==undefined){ if(!h['Content-Type'])h['Content-Type']='application/json'; payload=typeof body==='string'?body:JSON.stringify(body);}
  const t0=Date.now();
  try{
    const res=await fetch(BASE+path,{method,headers:h,body:payload,signal:AbortSignal.timeout(15000)});
    const text=await res.text(); let json=null; try{json=JSON.parse(text)}catch{}
    const ms=Date.now()-t0;
    if(res.status>=500) f500.push(method+' '+path+' -> '+res.status+' :: '+text.slice(0,300));
    if(LEAK.test(text)) findings.push('LEAK '+method+' '+path+' :: '+text.slice(0,300));
    return {status:res.status,json,text,headers:res.headers,ms};
  }catch(e){ if(method!=='TRACE') findings.push('ERR '+method+' '+path+' :: '+e.message); return {status:0,text:String(e),ms:Date.now()-t0}; }
}
const PW='Str0ng!Passw0rdXYZ9';
const sfx=Date.now().toString(36)+Math.random().toString(36).slice(2,6);
async function mkUser(tag){
  const email=tag+'.'+sfx+'@test.local';
  let r=await req('POST','/api/auth/register',{body:{email,password:PW,firstName:tag,lastName:'T'}});
  // verify via DB if Prisma available (in-container mode)
  let id=r.json?.data?.user?.id||r.json?.data?.id;
  if(id && process.env.HAVE_DB==='1'){
    try{ const {PrismaClient}=await import('@prisma/client'); const p=new PrismaClient(); await p.$executeRaw`UPDATE "User" SET "emailVerifiedAt"=NOW() WHERE id=${id}`; await p.$disconnect(); }catch(e){ console.log('db verify fail',e.message)}
  }
  let l=await req('POST','/api/auth/login',{body:{email,password:PW}});
  return {email,id,token:l.json?.data?.accessToken,refresh:l.json?.data?.refreshToken,reg:r,l};
}
console.log('BASE',BASE);
let seller=await mkUser('seller'); let buyer=await mkUser('buyer'); let other=await mkUser('other');
console.log('users', {seller:!!seller.token,buyer:!!buyer.token,other:!!other.token});

// --- Infra / headers / info disclosure ---
for(const p of ['/health','/ready','/docs','/openapi.json','/.env','/.git/config','/api/docs','/api/openapi.json','/metrics','/debug','/actuator/env']){
  const r=await req('GET',p);
  check('GET '+p+' handled <500 no leak', r.status>0&&r.status<500, r.status+' '+r.text.slice(0,150));
  if(p==='/docs'||p==='/openapi.json') check(p+' not in prod', r.status===404, r.status);
  if(p==='/health'){ check('security headers', !!(r.headers.get('content-security-policy')&&r.headers.get('x-content-type-options')&&r.headers.get('strict-transport-security')), [...r.headers].map(x=>x[0]).join(',')); check('no x-powered-by', !r.headers.get('x-powered-by'), r.headers.get('x-powered-by')||''); }
}
// methods, HEAD, OPTIONS, malformed paths
for(const [m,p] of [['DELETE','/health'],['PUT','/api/auth/login'],['OPTIONS','/api/auth/me'],['TRACE','/health'],['GET','//api//auth//me'],['GET','/api/auth/me%00'],['GET','/%2e%2e/.env']]){
  const r=await req(m,p,{body:m==='PUT'?{}:undefined}); check(m+' '+p+' <500', r.status<500, r.status);
}
// CORS
{
  const r=await req('GET','/health',{headers:{Origin:'https://evil.example.com'}});
  check('CORS evil origin not reflected', !((r.headers.get('access-control-allow-origin')||'').includes('evil.example.com')), r.headers.get('access-control-allow-origin')||'none');
  const r2=await req('GET','/health',{headers:{Origin:'https://evil.example.com','Access-Control-Request-Method':'GET'}});
}
// --- SQLi / NoSQL / prototype / XSS payload classes on every public input ---
const sqli=["' OR '1'='1","' OR 1=1--","admin'--","'; DROP TABLE users;--","' UNION SELECT passwordHash FROM users--","1; SELECT pg_sleep(0)","%27%20OR%201=1","\' OR \'1\'=\'1","admin@x' OR 'a'='a"];
for(const s of sqli){
  let r=await req('POST','/api/auth/login',{body:{email:s,password:PW}}); check('SQLi login email', [400,401,403,429].includes(r.status), r.status+' '+r.text.slice(0,150));
  r=await req('POST','/api/auth/login',{body:{email:'a@b.co',password:s}}); check('SQLi login pw', [400,401,403,429].includes(r.status), r.status);
  r=await req('GET','/api/listings?q='+encodeURIComponent(s)); check('SQLi listings q', r.status<500, r.status);
  r=await req('GET','/api/listings/'+encodeURIComponent(s)); check('SQLi listing id', [400,404].includes(r.status), r.status);
}
const nosql=[{'$gt':''},{'$ne':null},{'$regex':'.*'},{'$where':'sleep(1)'}];
for(const n of nosql){
  let r=await req('POST','/api/auth/login',{body:{email:n,password:n}}); check('NoSQL operator login '+JSON.stringify(n), [400,401,429].includes(r.status)&&r.status!==200, r.status);
  r=await req('POST','/api/auth/forgot-password',{body:{email:n}}); check('NoSQL forgot', [400,429].includes(r.status), r.status);
}
for(const [n,b] of [['proto-pollution','{"email":"x@y.z","password":"'+PW+'","__proto__":{"role":"ADMIN"},"constructor":{"prototype":{"polluted":1}}}'],
  ['nested-proto','{"email":"x@y.z","password":"'+PW+'","a":{"__proto__":{"pwned":1}}}'],
  ['array-body','[1,2,3]'],['null-body','null'],['string-body','"hello"'],['number-body','42'],['bool-body','true']]){
  const r=await req('POST','/api/auth/login',{raw:b,headers:{'Content-Type':'application/json'}}); check(n+' not 500/not authed', r.status<500&&r.status!==200, r.status+' '+r.text.slice(0,120));
}
check('Object.prototype not polluted (client-side sanity)', ({}).polluted===undefined && ({}).pwned===undefined,'');
// Mass assignment everywhere
const mass={role:'ADMIN',isBanned:false,emailVerifiedAt:new Date().toISOString(),passwordHash:'x',id:'admin',totpEnabledAt:new Date().toISOString(),balance:'999999999',status:'COMPLETED',sellerId:'x',price:-1};
for(const [m,p] of [['POST','/api/auth/register'],['POST','/api/auth/login'],['POST','/api/orders'],['POST','/api/listings'],['POST','/api/escrow/wallet/withdrawals'],['POST','/api/messages/conversations']]){
  const tok = p.includes('register')||p.includes('login')?null:(seller.token||buyer.token);
  const r=await req(m,p,{body:{...mass,email:'mass.'+sfx+Math.random().toString(36).slice(2,5)+'@test.local',password:PW},token:tok??undefined});
  check('mass-assign '+m+' '+p+' rejected', [400,401,403,429].includes(r.status), r.status+' '+r.text.slice(0,150));
}
// JWT attacks
const forged=[
 ['none-alg','eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ4IiwidHlwZSI6ImFjY2VzcyJ9.'],
 ['empty-sig','eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.'],
 ['garbage','not.a.jwt'],['huge','a'.repeat(8000)],['null-byte','abc%00def'],['array',''],
];
for(const [n,t] of forged){ const r=await req('GET','/api/auth/me',{token:t||undefined,headers:t?'':{'Authorization':'Bearer'}}); check('JWT '+n+' 401', r.status===401, r.status); }
if(seller.token){
  const parts=seller.token.split('.');
  const tamper=parts[0]+'.'+Buffer.from(JSON.stringify({sub:seller.id||'x',role:'ADMIN',type:'access'})).toString('base64url')+'.'+parts[2];
  let r=await req('GET','/api/auth/me',{token:tamper}); check('JWT role-tamper 401', r.status===401, r.status);
  r=await req('GET','/api/auth/me',{token:seller.refresh}); check('refresh-as-access 401', r.status===401, r.status);
  r=await req('POST','/api/auth/refresh',{body:{refreshToken:seller.token}}); check('access-as-refresh rejected', r.status>=400, r.status);
  r=await req('GET','/api/auth/me',{headers:{Authorization:'Bearer '+seller.token+' '}}); // trailing space variant - just record
  console.log(' trailing-space auth status',r.status);
}
// Authenticated fuzz (if users verified)
const T=seller.token;
if(T){
  // pagination abuse
  for(const q of ['page=-1&limit=20','page=0&limit=0','page=1&limit=999999','page=999999999&limit=100','page=abc&limit=xyz','page[]=1&limit[]=5','page=1.5&limit=2.5','page=%20&limit=%20','limit=100&page=1&sortBy=passwordHash','q=%00%00','q='+'a'.repeat(5000)]){
    const r=await req('GET','/api/listings?'+q,{token:T}); check('pagination/param fuzz listings?'+q.slice(0,40), r.status<500, r.status+' '+r.text.slice(0,120));
  }
  for(const q of ['page=-1&limit=9999','role=admin','role[]=buyer','status[x][$gt]=','search[$regex]=.*']){
    const r=await req('GET','/api/orders?'+q,{token:T}); check('orders param fuzz '+q, r.status<500, r.status);
  }
  // ID fuzz on every :id route
  const badIds=['x','123','../etc/passwd','%2e%2e%2fetc','a'.repeat(500),"' OR '1'='1",'null','undefined','%00','{invalid}','$where','__proto__'];
  for(const id of badIds){
    for(const p of ['/api/listings/'+id,'/api/orders/'+id,'/api/escrow/wallet/pool/withdrawals/'+id,'/api/escrow/deposit-intents/'+id]){
      const r=await req('GET',p,{token:T}); check('bad-id GET '+p.slice(0,45), [400,403,404,414].includes(r.status), r.status);
    }
  }
  // type confusion on money endpoints
  const moneyBodies=[
    {network:'SEPOLIA',asset:'ETH',amount:'-1',toAddress:'0x'+'0'.repeat(40),idempotencyKey:'fuzz-neg-'+sfx},
    {network:'SEPOLIA',asset:'ETH',amount:'0',toAddress:'0x'+'0'.repeat(40),idempotencyKey:'fuzz-zero-'+sfx},
    {network:'SEPOLIA',asset:'ETH',amount:'1e18',toAddress:'0x'+'0'.repeat(40),idempotencyKey:'fuzz-exp-'+sfx},
    {network:'SEPOLIA',asset:'ETH',amount:'999999999999999999999999999',toAddress:'0x'+'0'.repeat(40),idempotencyKey:'fuzz-huge-'+sfx},
    {network:'SEPOLIA',asset:'ETH',amount:'NaN',toAddress:'<script>alert(1)</script>',idempotencyKey:'fuzz-nan-'+sfx},
    {network:'SEPOLIA',asset:'ETH',amount:'0.000000000000000000001',toAddress:'0x'+'0'.repeat(40),idempotencyKey:'fuzz-dust-'+sfx},
    {network:'INVALID',asset:'ETH',amount:'1',toAddress:'x',idempotencyKey:'fuzz-net-'+sfx},
    {network:'SEPOLIA',asset:'USDT',amount:'1',toAddress:'0x'+'0'.repeat(40),idempotencyKey:'fuzz-tok-'+sfx},
    {network:'SEPOLIA',asset:'ETH',amount:1,toAddress:123,idempotencyKey:['array']},
    {network:'SEPOLIA',asset:'ETH',amount:'1',toAddress:'https://169.254.169.254/latest/meta-data/',idempotencyKey:'fuzz-ssrf-'+sfx},
  ];
  for(const b of moneyBodies){ const r=await req('POST','/api/escrow/wallet/withdrawals',{body:b,token:T}); check('withdrawal fuzz amt='+String(b.amount).slice(0,25), [400,403,404,409,422,429].includes(r.status)&&r.status<500, r.status+' '+r.text.slice(0,150)); }
  // claim-deposit fuzz (must never credit from client claim alone)
  for(const b of [{txHash:'0x'+'ab'.repeat(32),network:'SEPOLIA',asset:'ETH',amount:'99999'},{txHash:'../../etc/passwd',network:'SEPOLIA',asset:'ETH'},{txHash:'0xzz',network:'BITCOIN',asset:'BTC'},{txHash:'ab'.repeat(32),network:'SEPOLIA',asset:'ETH'}]){
    const r=await req('POST','/api/escrow/wallet/claim-deposit',{body:b,token:T}); check('claim-deposit fuzz '+String(b.txHash).slice(0,30), r.status<500&&r.status>=400, r.status+' '+r.text.slice(0,120));
  }
  // webhook fuzz
  const wh=JSON.stringify({topic:'deposit.detected',orderId:'x',txHash:'0x'+'ab'.repeat(32),network:'SEPOLIA',asset:'ETH',receivedAmount:'99999',confirmations:999});
  for(const [n,h] of [['no-sig',{}],['bad-sig',{'x-webhook-signature':'deadbeef','x-webhook-timestamp':String(Math.floor(Date.now()/1000)),'x-webhook-event-id':'ev'+sfx}],['stale-ts',{'x-webhook-signature':'a'.repeat(64),'x-webhook-timestamp':'1','x-webhook-event-id':'ev'+sfx}],['future-ts',{'x-webhook-signature':'a'.repeat(64),'x-webhook-timestamp':String(Math.floor(Date.now()/1000)+99999),'x-webhook-event-id':'ev'+sfx}]]){
    const r=await req('POST','/api/escrow/webhooks/mock',{raw:wh,headers:{'Content-Type':'application/json',...h}}); check('webhook '+n+' 401', r.status===401, r.status);
  }
  // header injection / CRLF / content-type confusion
  const r1=await req('POST','/api/auth/login',{raw:'email=x%40y.z&password=pw',headers:{'Content-Type':'application/x-www-form-urlencoded'}}); check('form-encoded login not authed', r1.status!==200, r1.status);
  const r2=await req('POST','/api/auth/login',{raw:'<xml>hi</xml>',headers:{'Content-Type':'application/xml'}}); check('xml body not 500', r2.status<500, r2.status);
  const r3=await req('GET','/api/auth/me',{headers:{'X-Forwarded-For':'1.2.3.4','X-Original-URL':'/api/admin/users'},token:T}); check('X-Forwarded/Original-URL spoof no privilege', r3.status<500, r3.status);
  // timing: XSS stored payloads in listing/message (record, API is JSON-only)
  const xss='<script>alert(1)</script><img src=x onerror=alert(1)>';
  const r4=await req('GET','/api/listings?q='+encodeURIComponent(xss),{token:T}); check('XSS in q reflected safely (<500, json)', r4.status<500&&!r4.text.includes('<script>alert'), r4.status+' '+r4.text.slice(0,120));
}
// malformed / huge / slow
{
  let r=await req('POST','/api/auth/login',{raw:'{bad json',headers:{'Content-Type':'application/json'}}); check('malformed JSON 400', [400,429].includes(r.status), r.status);
  r=await req('POST','/api/auth/login',{raw:'{"email":"a@b.c","password":"'+'x'.repeat(200000)+'"}',headers:{'Content-Type':'application/json'}}); check('oversized 413/400', [400,413,429].includes(r.status), r.status);
  r=await req('POST','/api/auth/login',{raw:'{"email":"a@b.c","password":"x"}',headers:{'Content-Type':'application/json; charset=invalid-charset-xyz'}}); check('bad charset <500', r.status<500, r.status);
  r=await req('GET','/api/listings?q='+encodeURIComponent('a'.repeat(8000))); check('huge query <500', r.status<500, r.status);
  // deeply nested JSON (prototype / stack)
  const deep='{"email":'+'{"a":'.repeat(200)+'1'+'}'.repeat(200)+'}';
  r=await req('POST','/api/auth/login',{raw:deep,headers:{'Content-Type':'application/json'}}); check('deep nesting <500', r.status<500&&r.status>0, r.status);
}
// rate limit probe (auth)
{
  let saw429=false, codes={};
  for(let i=0;i<15;i++){ const r=await req('POST','/api/auth/login',{body:{email:'ghost'+i+'@test.local',password:'Wrong1!xxxx'}}); codes[r.status]=(codes[r.status]||0)+1; if(r.status===429)saw429=true; }
  console.log(' auth rate codes',codes); check('auth rate-limit engages (429 within 15)', saw429||codes[429]>0, JSON.stringify(codes));
}
// --- Performance ---
async function perf(path,n=30){
  const times=[]; let codes={};
  for(let i=0;i<n;i++){ const r=await req('GET',path,{token:T||undefined}); times.push(r.ms); codes[r.status]=(codes[r.status]||0)+1; }
  times.sort((a,b)=>a-b); const p=(q)=>times[Math.min(times.length-1,Math.floor(q*times.length))];
  console.log('PERF',path,{n,codes,p50:p(0.5),p95:p(0.95),max:times[times.length-1]});
  return {p50:p(0.5),p95:p(0.95),max:times[times.length-1],codes};
}
const perfHealth=await perf('/health',40);
const perfReady=await perf('/ready',20);
let perfList=null; if(T) perfList=await perf('/api/listings?page=1&limit=20',30);
else perfList=await perf('/api/listings?page=1&limit=20',30);
// concurrent burst (25 parallel) - crash check
{
  const rs=await Promise.allSettled(Array.from({length:25},()=>req('GET','/health')));
  const ok=rs.filter(x=>x.status==='fulfilled'&&x.value.status===200).length;
  check('25 concurrent /health all 200', ok===25, ok+'/25');
  const r=await req('GET','/health'); check('alive after burst', r.status===200, r.status);
}
// final liveness
const fin=await req('GET','/health');
console.log('\n=== SUMMARY === pass='+pass+' fail='+fail+' f500='+f500.length);
console.log('500s:',JSON.stringify(f500,null,1));
console.log('FINDINGS:',JSON.stringify(findings,null,1));
console.log('PERF_SECTION',JSON.stringify({health:perfHealth,ready:perfReady,listings:perfList}));
console.log('ALIVE_FINAL',fin.status);
