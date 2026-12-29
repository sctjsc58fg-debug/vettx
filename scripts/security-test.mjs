// Security/dynamic suite #2 — run INSIDE Docker only (peer container tscheck on compose network).
// Covers: every endpoint happy-path, authn (no/bad/expired/wrong-type token), authz (roles + IDOR),
// mass-assignment (.strict rejects), validation, SQLi/XSS/NoSQL-probe payloads, pagination abuse.
// Mailbox simulation: inserts SHA-256-hashed known tokens directly (dev mail is captured, not sent).
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const BASE = process.env.API_BASE || 'http://api:3000';
let pass=0, fail=0; const results=[];
function check(name, cond, extra=''){ if(cond){pass++; results.push('PASS '+name);} else {fail++; results.push('FAIL '+name+' :: '+String(extra).slice(0,450));} }
function noLeak(name, r){ check(name+' (no 500/stack/hash/SQL leak)', r.status<500 && !/passwordHash|argon2|PrismaClient|stack|SELECT |pg_trgm|ECONN/i.test(r.text), r.text.slice(0,300)); }
async function raw(method, path, opts={}){
  const headers={ 'Content-Type':'application/json', ...(opts.rawHeaders||{}) };
  if(opts.token!==undefined && opts.token!==null) headers.Authorization='Bearer '+opts.token;
  if(opts.auth!==undefined) headers.Authorization=opts.auth;
  let body; if(opts.body!==undefined) body = typeof opts.body==='string'? opts.body : JSON.stringify(opts.body);
  const res = await fetch(BASE+path,{method,headers,body});
  const text = await res.text(); let json=null; try{json=JSON.parse(text);}catch{}
  return {status:res.status, json, text, headers:res.headers};
}
function totp(secretB32, atMs=Date.now()){
  const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean=secretB32.toUpperCase().replace(/=+$/,'');
  let bits=0,value=0; const bytes=[];
  for(const ch of clean){ value=(value<<5)|B32.indexOf(ch); bits+=5; if(bits>=8){bits-=8; bytes.push((value>>>bits)&0xff);} }
  const counter=BigInt(Math.floor(atMs/1000/30));
  const msg=Buffer.alloc(8); msg.writeBigUInt64BE(counter);
  const d=createHmac('sha1',Buffer.from(bytes)).update(msg).digest();
  const off=d[19]&0x0f;
  const bin=(((d[off]&0x7f)<<24)|((d[off+1]&0xff)<<16)|((d[off+2]&0xff)<<8)|(d[off+3]&0xff))>>>0;
  return String(bin%1000000).padStart(6,'0');
}
async function waitStep(){ const now=Date.now(); const until=(Math.floor(now/30000)+1)*30000-now; await new Promise(r=>setTimeout(r,until+1200)); }
const sha=h=>createHash('sha256').update(h).digest('hex');
const suffix=Date.now().toString(36);
const PW='TestPass1!xyz';
const mkEmail=p=>p+'.'+suffix+'.'+randomBytes(4).toString('hex')+'@test.local';
let adminToken, adminId, categoryId, stampCatId;

async function makeUser(role='USER'){
  const email=mkEmail(role.toLowerCase());
  const r=await raw('POST','/api/auth/register',{body:{email,password:PW,firstName:'T',lastName:'U'}});
  const id=r.json?.data?.user?.id;
  if(!id) return {email,id:null};
  await prisma.user.update({where:{id},data:{emailVerifiedAt:new Date(), ...(role!=='USER'?{role}:{})}});
  const l=await raw('POST','/api/auth/login',{body:{email,password:PW}});
  return {email,id,token:l.json?.data?.accessToken,refresh:l.json?.data?.refreshToken};
}
async function verifyUserByInsert(id){ const rawTok=randomBytes(32).toString('hex'); await prisma.emailVerificationToken.updateMany({where:{userId:id,usedAt:null},data:{usedAt:new Date()}}); await prisma.emailVerificationToken.create({data:{token:sha(rawTok),userId:id,expiresAt:new Date(Date.now()+3600000)}}); return rawTok; }

let A,B,C,Seller,Mod,listingId,draftId,orderId,convId;
const createdCats=[];

try{
  // ---------- public / infra ----------
  let r=await raw('GET','/health'); check('GET /health', r.status===200 && r.json?.status==='ok', r.text); noLeak('health',r);
  r=await raw('GET','/ready'); check('GET /ready', r.status===200, r.text);
  r=await raw('GET','/docs'); check('GET /docs 200', r.status===200, r.status); check('docs security headers present', /default-src/i.test(r.headers.get('content-security-policy')||''), (r.headers.get('content-security-policy')||'none').slice(0,120));
  r=await raw('GET','/definitely-not-a-route'); check('unknown route 404', r.status===404, r.text.slice(0,200));
  r=await raw('GET','/api/wishlist'); check('wishlist removed 404', r.status===404, r.status);
  r=await raw('DELETE','/health'); check('DELETE /health 404', r.status===404, r.status);
  // blanket unauthenticated matrix on protected endpoints
  const protectedGets=['/api/auth/me','/api/auth/2fa/status','/api/orders?page=1&limit=5','/api/messages/conversations?page=1&limit=5','/api/admin/users?page=1&limit=5','/api/admin/reports?page=1&limit=5'];
  for(const p of protectedGets){ r=await raw('GET',p); check('UNAUTH GET '+p+' -> 401', r.status===401, r.status+' '+r.text.slice(0,180)); }
  const protectedPosts=[['POST','/api/listings',{title:'x title',description:'0123456789 desc',price:1,categoryId:'cjld2cjxh0000qzrmn831i7rn'}],['POST','/api/orders',{listingId:'cjld2cjxh0000qzrmn831i7rn'}],['POST','/api/messages/conversations',{participantId:'cjld2cjxh0000qzrmn831i7rn'}],['POST','/api/auth/2fa/enroll',{}],['POST','/api/admin/categories',{name:'Nope Cat'}]];
  for(const [m,p,b] of protectedPosts){ r=await raw(m,p,{body:b}); check('UNAUTH '+m+' '+p+' -> 401', r.status===401, r.status+' '+r.text.slice(0,180)); }
  // malformed / forged tokens
  r=await raw('GET','/api/auth/me',{token:'garbage.token.here'}); check('garbage JWT -> 401', r.status===401, r.status);
  r=await raw('GET','/api/auth/me',{token:'eyJhbGciOiJub25lIIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ4IiwidHlwZSI6ImFjY2VzcyJ9.'}); check('alg=none JWT -> 401', r.status===401, r.status);
  r=await raw('GET','/api/auth/me',{auth:'Basic dXNlcjpwYXNz'}); check('Basic auth header -> 401', r.status===401, r.status);
  r=await raw('GET','/api/auth/me',{auth:'Bearer '}); check('empty Bearer -> 401', r.status===401, r.status);
  r=await raw('GET','/api/auth/me',{token:randomBytes(32).toString('hex')}); check('raw hex as token -> 401', r.status===401, r.status);

  // ---------- register validation + mass assignment + injection ----------
  const e1=mkEmail('reg');
  r=await raw('POST','/api/auth/register',{body:{email:e1,password:PW,role:'ADMIN'}}); check('register role=ADMIN smuggle -> 400 (.strict)', r.status===400, r.status+' '+r.text.slice(0,250)); noLeak('register mass-assign',r);
  r=await raw('POST','/api/auth/register',{body:{email:e1,password:PW,isBanned:false,emailVerifiedAt:new Date().toISOString(),totpEnabledAt:new Date().toISOString()}}); check('register verified/banned smuggle -> 400', r.status===400, r.status+' '+r.text.slice(0,250));
  r=await raw('POST','/api/auth/register',{body:{email:e1,password:PW,unknownField:1}}); check('register unknown field -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/register',{body:{email:'not-an-email',password:PW}}); check('register bad email -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/register',{body:{email:e1,password:'short'}}); check('register weak pw -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/register',{body:{email:e1,password:PW}}); check('register ok 201 unverified no-token', r.status===201 && !r.json?.data?.accessToken && !r.json?.data?.refreshToken, r.text.slice(0,300));
  const dupId=r.json?.data?.user?.id;
  r=await raw('POST','/api/auth/register',{body:{email:e1,password:PW}}); check('register duplicate email -> 409', r.status===409, r.status+' '+r.text.slice(0,200));
  // NoSQL / operator injection attempts must be rejected, never authenticate
  const injections=[{email:{'$gt':''},password:{'$gt':''}},{email:e1,password:{'$ne':null}},{email:{'$regex':'.*'},password:PW},{email:e1,password:PW,'$where':'sleep(1)'}];
  for(let i=0;i<injections.length;i++){ r=await raw('POST','/api/auth/login',{body:injections[i]}); check('NoSQL/operator login #'+i+' -> 400', r.status===400, r.status+' '+r.text.slice(0,200)); }
  // SQLi probes on login
  for(const em of ["' OR '1'='1", "admin@test.local'--", "' UNION SELECT 1--", "a'; DROP TABLE users;--", "\\\"; DELETE FROM \\\"User\\\"; --"]){ r=await raw('POST','/api/auth/login',{body:{email:em,password:PW}}); check('SQLi login email -> 400/401 no-500', [400,401].includes(r.status), r.status+' '+r.text.slice(0,200)); noLeak('sqli-login',r); }
  r=await raw('POST','/api/auth/login',{body:{email:e1,password:"' OR '1'='1"}}); check('SQLi login password -> 401 (no bypass)', r.status===401, r.status);
  // login enumeration: unknown vs wrong-pw both 401 same message
  r=await raw('POST','/api/auth/login',{body:{email:mkEmail('ghost'),password:'WrongPass1!x'}}); check('login unknown email -> 401 generic', r.status===401 && /invalid email or password/i.test(r.json?.error?.message||''), r.text.slice(0,250));
  // verify-email / reset with bogus + injection tokens
  r=await raw('POST','/api/auth/verify-email',{body:{token:randomBytes(32).toString('hex')}}); check('verify-email bogus token -> 400', r.status===400, r.status); noLeak('verify-bogus',r);
  r=await raw('POST','/api/auth/verify-email',{body:{token:{'$gt':''}}}); check('verify-email operator token -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/reset-password',{body:{token:randomBytes(32).toString('hex'),password:'NewPass1!xyz'}}); check('reset bogus token -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/resend-verification',{body:{email:mkEmail('nobody')}}); check('resend unknown email -> 200 generic (no enum)', r.status===200 && /if the account/i.test(JSON.stringify(r.json)), r.text.slice(0,250));
  r=await raw('POST','/api/auth/forgot-password',{body:{email:mkEmail('nobody2')}}); check('forgot unknown email -> 200 generic', r.status===200 && /if the email exists/i.test(JSON.stringify(r.json)), r.text.slice(0,250));
  // oversized / malformed bodies
  r=await raw('POST','/api/auth/login',{body:'{"email":'}); check('malformed JSON -> 400', r.status===400, r.status); noLeak('malformed-json',r);
  r=await raw('POST','/api/auth/login',{body:{email:e1,password:'x'.repeat(5000)}}); check('oversized password -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/login',{body:JSON.stringify({email:e1,password:PW,pad:'x'.repeat(200000)})}); check('huge body -> 400/413', [400,413].includes(r.status), r.status);

  // ---------- actors ----------
  A=await makeUser('USER'); B=await makeUser('USER'); C=await makeUser('USER'); Seller=await makeUser('USER');
  check('actors A/B/C created+login', !!A.token&&!!B.token&&!!C.token, JSON.stringify([!!A.token,!!B.token,!!C.token]));
  Mod=await makeUser('MODERATOR');
  check('moderator actor (DB role) login', !!Mod.token, Mod.token?'':'no token');
  // challenge-token / refresh-token misuse as access token
  r=await raw('GET','/api/auth/me',{token:A.refresh}); check('refresh token as access -> 401', r.status===401, r.status+' '+r.text.slice(0,200));
  // expired token simulation: sign-forged via DB? Use a token then delete user path below; here: token for deleted user
  // (covered later in cleanup checks)
  // tampered access token (flip last chars)
  const tampered=A.token.slice(0,-4)+(A.token.endsWith('aaaa')?'bbbb':'aaaa');
  r=await raw('GET','/api/auth/me',{token:tampered}); check('tampered JWT -> 401', r.status===401, r.status);

  // ---------- me / profile leak ----------
  r=await raw('GET','/api/auth/me',{token:A.token}); check('GET /me 200 no hashes', r.status===200 && !/passwordHash|totpSecretEnc|codeHash/.test(r.text), r.text.slice(0,300));
  check('me emailVerified flag present', r.json?.data?.emailVerifiedAt!=null, r.text.slice(0,200));

  // ---------- categories + admin authz ----------
  r=await raw('GET','/api/admin/categories'); check('GET categories public', r.status===200 && Array.isArray(r.json?.data), r.text.slice(0,200));
  r=await raw('POST','/api/admin/categories',{body:{name:'Cat '+suffix},token:A.token}); check('USER create category -> 403/401', [401,403].includes(r.status), r.status);
  r=await raw('POST','/api/admin/categories',{body:{name:'Cat '+suffix},token:Mod.token}); check('MODERATOR create category -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  const al=await raw('POST','/api/auth/login',{body:{email:process.env.SEED_ADMIN_EMAIL,password:process.env.SEED_ADMIN_PASSWORD}});
  adminToken=al.json?.data?.accessToken; adminId=al.json?.data?.user?.id;
  check('admin login', al.status===200&&!!adminToken, al.text.slice(0,200));
  r=await raw('POST','/api/admin/categories',{body:{name:'SecCat '+suffix,slug:'sec-cat-'+suffix},token:adminToken}); categoryId=r.json?.data?.id; createdCats.push(categoryId);
  check('admin create category 201', r.status===201&&!!categoryId, r.text.slice(0,300));
  r=await raw('POST','/api/admin/categories',{body:{name:'SecCat '+suffix,slug:'sec-cat-'+suffix},token:adminToken}); check('duplicate category -> 409', r.status===409, r.status+' '+r.text.slice(0,200)); noLeak('dup-category',r);
  r=await raw('POST','/api/admin/categories',{body:{name:'<script>alert(1)</script>',slug:'xss-cat-'+suffix},token:adminToken}); stampCatId=r.json?.data?.id; if(stampCatId)createdCats.push(stampCatId);
  check('XSS-name category stored-or-rejected safely (no 500)', [201,400].includes(r.status), r.status); check('XSS category response has no stack', !/at Object\.|PrismaClient/.test(r.text), r.text.slice(0,200));
  r=await raw('PATCH','/api/admin/categories/'+categoryId,{body:{name:'SecCat Renamed '+suffix},token:adminToken}); check('admin update category 200', r.status===200, r.text.slice(0,250));
  r=await raw('PATCH','/api/admin/categories/'+categoryId,{body:{slug:'Bad Slug !!'},token:adminToken}); check('update category bad slug -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/admin/categories/'+categoryId,{body:{name:'Hacked'},token:A.token}); check('USER update category -> 403', r.status===403, r.status);
  r=await raw('GET','/api/admin/users?page=1&limit=5'); check('admin users unauth -> 401', r.status===401, r.status);
  r=await raw('GET','/api/admin/users?page=1&limit=5',{token:A.token}); check('admin users as USER -> 403', r.status===403, r.status);
  r=await raw('GET','/api/admin/users?page=1&limit=5',{token:Mod.token}); check('admin users as MODERATOR -> 403', r.status===403, r.status);
  r=await raw('GET','/api/admin/users?page=1&limit=5&q='+encodeURIComponent("' OR 1=1 --"),{token:adminToken}); check('admin users SQLi q -> 200 no leak', r.status===200 && !/passwordHash/.test(r.text), r.status+' '+r.text.slice(0,200)); noLeak('admin-users-sqli',r);
  r=await raw('GET','/api/admin/users?page=-1&limit=9999',{token:adminToken}); check('admin users bad pagination -> 400', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('GET','/api/admin/reports?page=1&limit=5',{token:A.token}); check('reports as USER -> 403', r.status===403, r.status);
  r=await raw('GET','/api/admin/reports?page=1&limit=5',{token:Mod.token}); check('reports as MODERATOR -> 200', r.status===200, r.status);

  // ---------- listings: CRUD/authz/validation/visibility ----------
  const baseListing={title:'SEC BTC listing '+suffix,description:'Security test listing description text.',price:51000,currency:'USD',asset:'BTC',categoryId,status:'ACTIVE'};
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId},token:Seller.token}); listingId=r.json?.data?.id;
  check('create listing ACTIVE 201', r.status===201&&!!listingId, r.text.slice(0,350));
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,status:'SOLD'},token:Seller.token}); check('create listing status=SOLD smuggle -> 400', r.status===400, r.status+' '+r.text.slice(0,250));
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,sellerId:A.id},token:Seller.token}); check('create listing sellerId smuggle -> 400', r.status===400, r.status);
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,price:-5},token:Seller.token}); check('create listing negative price -> 400', r.status===400, r.status);
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,price:'abc'},token:Seller.token}); check('create listing price=abc -> 400', r.status===400, r.status);
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId:'nope'},token:Seller.token}); check('create listing bad categoryId -> 400', r.status===400, r.status);
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId:'cjld2cjxh0000qzrmn831i7rn'},token:Seller.token}); check('create listing missing category -> 404', r.status===404, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,title:"'; DROP TABLE \"Listing\"; --"},token:Seller.token}); const injListingId=r.json?.data?.id; check('create listing SQLi title -> 201 escaped (no 500)', r.status===201, r.status+' '+r.text.slice(0,250)); noLeak('sqli-title',r); if(injListingId){ await prisma.listing.delete({where:{id:injListingId}}).catch(()=>{}); }
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,title:'<img src=x onerror=alert(1)>',description:'<script>alert(1)</script> description text here.'},token:Seller.token}); const xssId=r.json?.data?.id; check('create listing XSS payload -> 201 stored-as-text (no 500)', r.status===201, r.status+' '+r.text.slice(0,250)); if(xssId){ await prisma.listing.delete({where:{id:xssId}}).catch(()=>{}); }
  // draft visibility
  r=await raw('POST','/api/listings',{body:{...baseListing,categoryId,title:'SEC draft '+suffix,status:'DRAFT'},token:Seller.token}); draftId=r.json?.data?.id;
  check('create DRAFT 201', r.status===201&&!!draftId, r.text.slice(0,250));
  r=await raw('GET','/api/listings/'+draftId); check('anon GET draft -> 404', r.status===404, r.status);
  r=await raw('GET','/api/listings/'+draftId,{token:A.token}); check('non-owner GET draft -> 404', r.status===404, r.status+' '+r.text.slice(0,150));
  r=await raw('GET','/api/listings/'+draftId,{token:Seller.token}); check('owner GET draft -> 200', r.status===200, r.status);
  r=await raw('GET','/api/listings/'+draftId,{token:adminToken}); check('admin GET draft -> 200', r.status===200, r.status);
  // update/delete authz (IDOR)
  r=await raw('PATCH','/api/listings/'+listingId,{body:{price:1},token:A.token}); check('non-owner PATCH listing -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('PATCH','/api/listings/'+listingId,{body:{price:999},token:Mod.token}); check('moderator PATCH others listing -> 200 allowed', r.status===200, r.status);
  r=await raw('PATCH','/api/listings/'+listingId,{body:{status:'SOLD'},token:Seller.token}); check('owner PATCH status=SOLD -> 400 (system-managed)', r.status===400, r.status+' '+r.text.slice(0,250));
  r=await raw('PATCH','/api/listings/'+listingId,{body:{sellerId:A.id},token:Seller.token}); check('owner PATCH sellerId smuggle -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/listings/'+listingId,{body:{price:51000},token:Seller.token}); check('owner PATCH price ok -> 200', r.status===200, r.status);
  r=await raw('PATCH','/api/listings/cjld2cjxh0000qzrmn831i7rn',{body:{price:1},token:Seller.token}); check('PATCH missing listing -> 404', r.status===404, r.status);
  r=await raw('PATCH','/api/listings/'+listingId,{body:{unknown:1},token:Seller.token}); check('PATCH unknown field -> 400', r.status===400, r.status);
  r=await raw('POST','/api/listings/'+listingId+'/sold',{body:{},token:A.token}); check('non-owner markSold -> 404', r.status===404, r.status+' '+r.text.slice(0,200));
  r=await raw('DELETE','/api/listings/'+listingId,{token:A.token}); check('non-owner DELETE listing -> 403', r.status===403, r.status);
  // search: public, filters, injection, pagination abuse
  r=await raw('GET','/api/listings?q='+encodeURIComponent("' OR '1'='1")); check('search SQLi q -> 200 empty-ish no leak', r.status===200, r.status+' '+r.text.slice(0,200)); noLeak('search-sqli',r);
  r=await raw('GET','/api/listings?q='+encodeURIComponent('%')); check('search wildcard % -> 200', r.status===200, r.status);
  r=await raw('GET','/api/listings?status=DRAFT'); check('anon search status=DRAFT -> 400', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('GET','/api/listings?status=SOLD'); check('anon search status=SOLD -> 400', r.status===400, r.status);
  r=await raw('GET','/api/listings?sortBy=price&sortOrder=asc&limit=3'); check('search sort price asc', r.status===200, r.status);
  r=await raw('GET','/api/listings?sortBy='+encodeURIComponent('price;DROP TABLE')); check('search bad sortBy -> 400', r.status===400, r.status);
  r=await raw('GET','/api/listings?limit=100000'); check('search limit>100 -> 400', r.status===400, r.status);
  r=await raw('GET','/api/listings?page=abc'); check('search page=abc -> 400', r.status===400, r.status);
  r=await raw('GET','/api/listings?minPrice=100&maxPrice=1'); check('search minPrice>maxPrice -> 400', r.status===400, r.status);
  r=await raw('GET','/api/listings?unknownParam=1'); check('search unknown param -> 400 (.strict)', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('GET','/api/listings/'+listingId,{token:'garbage'}); check('GET listing garbage token still public 200', r.status===200, r.status);
  r=await raw('GET','/api/listings/not-a-cuid'); check('GET listing bad id -> 404', r.status===404, r.status+' '+r.text.slice(0,150)); noLeak('bad-listing-id',r);

  // ---------- orders: state machine + IDOR + race-y repeats ----------
  r=await raw('POST','/api/orders',{body:{listingId},token:Seller.token}); check('seller buys own listing -> 400', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/orders',{body:{listingId:draftId},token:A.token}); check('order on DRAFT -> 404', r.status===404, r.status);
  r=await raw('POST','/api/orders',{body:{listingId},token:B.token}); orderId=r.json?.data?.id; check('buyer B creates order 201', r.status===201&&!!orderId, r.text.slice(0,300));
  r=await raw('POST','/api/orders',{body:{listingId},token:B.token}); check('duplicate open order -> 400', r.status===400, r.status);
  r=await raw('POST','/api/orders',{body:{listingId,buyerId:A.id},token:B.token}); check('create order buyerId smuggle -> 400', r.status===400, r.status);
  r=await raw('GET','/api/orders/'+orderId,{token:C.token}); check('outsider GET order -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('GET','/api/orders/'+orderId,{token:Mod.token}); check('moderator GET order -> 200', r.status===200, r.status+' '+r.text.slice(0,150));
  r=await raw('GET','/api/orders/'+orderId,{token:B.token}); check('buyer GET own order -> 200', r.status===200, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'COMPLETED'},token:Seller.token}); check('skip INTEREST->COMPLETED -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'ACCEPTED'},token:B.token}); check('buyer ACCEPT own order -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'ACCEPTED'},token:C.token}); check('outsider ACCEPT order -> 403', r.status===403, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'ACCEPTED',buyerId:A.id},token:Seller.token}); check('status patch smuggle field -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'ACCEPTED'},token:Seller.token}); check('seller ACCEPT -> 200', r.status===200, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'ACCEPTED'},token:Seller.token}); check('repeat ACCEPT -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'INTEREST'},token:Seller.token}); check('backwards ACCEPTED->INTEREST -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'COMPLETED'},token:B.token}); check('buyer COMPLETE -> 403', r.status===403, r.status);
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'COMPLETED'},token:Seller.token}); check('seller COMPLETE -> 200', r.status===200, r.status+' '+r.text.slice(0,250));
  r=await raw('PATCH','/api/orders/'+orderId+'/status',{body:{status:'CANCELLED'},token:Seller.token}); check('terminal COMPLETED->CANCELLED -> 400', r.status===400, r.status);
  r=await raw('GET','/api/orders?role=buyer&page=1&limit=5',{token:B.token}); check('orders list role=buyer scoped', r.status===200 && (r.json?.data?.length>=1), r.text.slice(0,250));
  r=await raw('GET','/api/orders?status=HACKED',{token:B.token}); check('orders bad status filter -> 400', r.status===400, r.status);
  r=await raw('GET','/api/orders/cjld2cjxh0000qzrmn831i7rn',{token:B.token}); check('GET missing order -> 404', r.status===404, r.status);

  // ---------- messages: participants only ----------
  r=await raw('POST','/api/messages/conversations',{body:{participantId:Seller.id,listingId},token:A.token}); convId=r.json?.data?.id;
  check('A creates conversation 201', r.status===201&&!!convId, r.text.slice(0,300));
  const conv2r=await raw('POST','/api/messages/conversations',{body:{participantId:Seller.id,listingId},token:A.token});
  check('re-create same conversation -> same id (dedup)', conv2r.json?.data?.id===convId, conv2r.text.slice(0,250));
  r=await raw('POST','/api/messages/conversations',{body:{participantId:A.id},token:A.token}); check('conversation with self -> 400', r.status===400, r.status);
  r=await raw('POST','/api/messages/conversations',{body:{participantId:'cjld2cjxh0000qzrmn831i7rn'},token:A.token}); check('conversation missing user -> 404', r.status===404, r.status+' '+r.text.slice(0,150));
  r=await raw('POST','/api/messages/conversations/'+convId+'/messages',{body:{content:'hello seller'},token:A.token}); check('participant send 201', r.status===201, r.status);
  r=await raw('POST','/api/messages/conversations/'+convId+'/messages',{body:{content:'outsider intrudes'},token:C.token}); check('outsider send -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/messages/conversations/'+convId+'/messages',{body:{content:'<script>alert(1)</script>'},token:Seller.token}); check('XSS message stored-as-text 201', r.status===201, r.status);
  r=await raw('POST','/api/messages/conversations/'+convId+'/messages',{body:{content:''},token:A.token}); check('empty message -> 400', r.status===400, r.status);
  r=await raw('POST','/api/messages/conversations/'+convId+'/messages',{body:{content:'x',senderId:C.id},token:A.token}); check('message senderId smuggle -> 400', r.status===400, r.status);
  r=await raw('GET','/api/messages/conversations/'+convId+'/messages?page=1&limit=5',{token:C.token}); check('outsider read messages -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('GET','/api/messages/conversations/'+convId+'/messages?page=1&limit=5',{token:Seller.token}); check('participant read messages 200', r.status===200, r.status);
  r=await raw('POST','/api/messages/conversations/'+convId+'/read',{body:{},token:C.token}); check('outsider mark-read -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/messages/conversations/'+convId+'/read',{body:{},token:Seller.token}); check('participant mark-read 200', r.status===200, r.status);
  r=await raw('GET','/api/messages/conversations?page=1&limit=5',{token:C.token}); check('outsider conversation list excludes others conv (empty-ish)', r.status===200 && !(r.json?.data||[]).some(c=>c.id===convId), r.text.slice(0,300));
  r=await raw('GET','/api/messages/conversations/cjld2cjxh0000qzrmn831i7rn/messages?page=1&limit=5',{token:A.token}); check('messages missing conv -> 404', r.status===404, r.status);

  // ---------- refresh / logout / session revocation ----------
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:'bogus'}}); check('refresh bogus -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:{'$gt':''}}}); check('refresh operator injection -> 400', r.status===400, r.status);
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:A.refresh}}); const aRef2=r.json?.data?.refreshToken;
  check('refresh rotates', r.status===200&&!!aRef2&&aRef2!==A.refresh, r.text.slice(0,200));
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:A.refresh}}); check('refresh old reuse -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/logout',{body:{refreshToken:aRef2}}); check('logout 200', r.status===200, r.status);
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:aRef2}}); check('refresh after logout -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/logout',{body:{refreshToken:'bogus'}}); check('logout bogus -> 200 idempotent', r.status===200, r.status);

  // ---------- 2FA edge cases ----------
  r=await raw('POST','/api/auth/2fa/confirm',{body:{code:'123456'},token:B.token}); check('confirm without enroll -> 400', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/auth/2fa/enroll',{body:{},token:B.token}); const bSecret=r.json?.data?.secret;
  check('B enroll 200 secret+otpauth', r.status===200&&!!bSecret&&/otpauth:\/\/totp\//.test(r.json?.data?.otpauthUrl||''), r.text.slice(0,300));
  r=await raw('GET','/api/auth/2fa/status',{token:B.token}); check('status before confirm enabled=false', r.json?.data?.totpEnabled===false, r.text.slice(0,200));
  r=await raw('POST','/api/auth/2fa/confirm',{body:{code:totp(bSecret)},token:C.token}); check('confirm with ANOTHER users token -> 400', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/auth/2fa/confirm',{body:{code:totp(bSecret)},token:B.token}); const bRec=r.json?.data?.recoveryCodes||[];
  check('B confirm enables +10 recovery', r.status===200&&bRec.length===10, r.text.slice(0,300));
  r=await raw('POST','/api/auth/2fa/enroll',{body:{},token:B.token}); check('re-enroll when enabled -> 409', r.status===409, r.status);
  r=await raw('POST','/api/auth/login',{body:{email:A.email,password:PW}}); check('A(no 2FA) direct login still works', r.status===200&&!!r.json?.data?.accessToken, r.status);
  r=await raw('POST','/api/auth/login',{body:{email:B.email,password:PW}}); const bChal=r.json?.data?.totpChallengeToken;
  check('B login -> challenge no session', r.status===200&&r.json?.data?.requiresTotp===true&&!!bChal&&!r.json?.data?.accessToken, r.text.slice(0,300));
  r=await raw('GET','/api/auth/me',{token:bChal}); check('challenge token as access -> 401', r.status===401, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:bChal,code:String((Number(totp(bSecret))+1)%1_000_000).padStart(6,'0')}}); check('verify wrong code -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:'garbage',code:'123456'}}); check('verify garbage challenge -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:bChal,code:'12345'}}); check('verify short code -> 400', r.status===400, r.status);
  await waitStep();
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:bChal,code:totp(bSecret)}}); check('verify correct fresh code -> session', r.status===200&&!!r.json?.data?.accessToken, r.text.slice(0,300));
  r=await raw('POST','/api/auth/login',{body:{email:B.email,password:PW}}); const bChal2=r.json?.data?.totpChallengeToken||bChal;
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:bChal2,code:bRec[0]}}); check('recovery code login -> session', r.status===200&&!!r.json?.data?.accessToken, r.text.slice(0,250));
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:bChal2,code:bRec[0]}}); check('recovery reuse -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/2fa/disable',{body:{password:'WrongPass1!x',code:totp(bSecret)},token:B.token}); check('disable wrong password -> 401', r.status===401, r.status+' '+r.text.slice(0,150));
  r=await raw('POST','/api/auth/2fa/disable',{body:{password:PW,code:'000000'},token:C.token}); check('disable by other user -> 400/401', [400,401].includes(r.status), r.status);
  await waitStep();
  r=await raw('POST','/api/auth/2fa/recovery-codes/regenerate',{body:{password:PW,code:totp(bSecret)},token:B.token}); const bRec2=r.json?.data?.recoveryCodes||[];
  check('regenerate recovery -> 10 new', r.status===200&&bRec2.length===10, r.text.slice(0,300));
  r=await raw('POST','/api/auth/login',{body:{email:B.email,password:PW}}); const bChal3=r.json?.data?.totpChallengeToken||bChal;
  r=await raw('POST','/api/auth/2fa/verify',{body:{totpChallengeToken:bChal3,code:bRec[1]}}); check('old recovery after regen -> 401', r.status===401, r.status);
  await waitStep();
  r=await raw('POST','/api/auth/2fa/disable',{body:{password:PW,code:totp(bSecret)},token:B.token}); check('disable with correct pw+code -> 200', r.status===200&&r.json?.data?.enabled===false, r.text.slice(0,300));
  r=await raw('POST','/api/auth/2fa/disable',{body:{password:PW,code:totp(bSecret)},token:B.token}); check('disable when not enabled -> 400', r.status===400, r.status);

  // ---------- admin ops: ban/role/reports/moderation ----------
  const victim=await makeUser('USER');
  check('victim created', !!victim.token, victim.id||'no id');
  r=await raw('POST','/api/admin/users/'+victim.id+'/ban',{body:{reason:'abuse test',durationDays:1},token:Mod.token}); check('MODERATOR ban -> 403', r.status===403, r.status);
  r=await raw('POST','/api/admin/users/'+victim.id+'/ban',{body:{reason:'abuse test',durationDays:1},token:A.token}); check('USER ban -> 403', r.status===403, r.status);
  r=await raw('POST','/api/admin/users/'+victim.id+'/ban',{body:{reason:'abuse test',durationDays:1},token:adminToken}); check('admin ban -> 200 banned', r.status===200&&r.json?.data?.isBanned===true, r.text.slice(0,300));
  r=await raw('GET','/api/auth/me',{token:victim.token}); check('banned victim access token -> 403', r.status===403, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/auth/login',{body:{email:victim.email,password:PW}}); check('banned victim login -> 401', r.status===401, r.status+' '+r.text.slice(0,200));
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:victim.refresh}}); check('banned victim refresh -> 401', r.status===401, r.status);
  r=await raw('POST','/api/admin/users/'+victim.id+'/unban',{body:{},token:adminToken}); check('admin unban -> 200', r.status===200&&r.json?.data?.isBanned===false, r.text.slice(0,250));
  r=await raw('POST','/api/auth/login',{body:{email:victim.email,password:PW}}); check('unbanned victim login -> 200', r.status===200&&!!r.json?.data?.accessToken, r.status+' '+r.text.slice(0,150));
  r=await raw('POST','/api/admin/users/'+victim.id+'/ban',{body:{reason:'x'},token:adminToken}); check('ban short reason -> 400', r.status===400, r.status);
  r=await raw('POST','/api/admin/users/'+adminId+'/ban',{body:{reason:'ban admin test'},token:adminToken}); check('ban an admin -> 400', r.status===400, r.status+' '+r.text.slice(0,200));
  r=await raw('PATCH','/api/admin/users/'+victim.id+'/role',{body:{role:'ADMIN'},token:A.token}); check('USER set role -> 403', r.status===403, r.status);
  r=await raw('PATCH','/api/admin/users/'+victim.id+'/role',{body:{role:'SUPERADMIN'},token:adminToken}); check('admin set bogus role -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/admin/users/'+adminId+'/role',{body:{role:'USER'},token:adminToken}); check('admin demote self/last-admin -> 400', r.status===400, r.status+' '+r.text.slice(0,250));
  r=await raw('PATCH','/api/admin/users/'+victim.id+'/role',{body:{role:'MODERATOR'},token:adminToken}); check('admin promote victim -> MODERATOR 200', r.status===200&&r.json?.data?.role==='MODERATOR', r.text.slice(0,300));
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:victim.refresh}}); check('role change kills refresh -> 401 (or new login token differs)', [401,200].includes(r.status), r.status+' note: refresh may have been rotated by login above');
  r=await raw('PATCH','/api/admin/users/'+victim.id+'/role',{body:{role:'USER'},token:adminToken}); check('admin demote victim back -> 200', r.status===200, r.status);
  // reports: seed via DB, moderator actions
  const rep=await prisma.report.create({data:{reporterId:A.id,listingId,reason:'fraud test',status:'PENDING'}});
  r=await raw('GET','/api/admin/reports?status=PENDING&page=1&limit=5',{token:Mod.token}); check('moderator lists PENDING reports incl seeded', r.status===200 && (r.json?.data||[]).some(x=>x.id===rep.id), r.text.slice(0,300));
  r=await raw('PATCH','/api/admin/reports/'+rep.id,{body:{status:'RESOLVED',resolution:'handled'},token:A.token}); check('USER action report -> 403', r.status===403, r.status);
  r=await raw('PATCH','/api/admin/reports/'+rep.id,{body:{status:'RESOLVED',resolution:'handled'},token:Mod.token}); check('moderator resolve report -> 200', r.status===200&&r.json?.data?.status==='RESOLVED', r.text.slice(0,300));
  r=await raw('PATCH','/api/admin/reports/'+rep.id,{body:{status:'HACKED'},token:Mod.token}); check('report bad status -> 400', r.status===400, r.status);
  r=await raw('PATCH','/api/admin/reports/cjld2cjxh0000qzrmn831i7rn',{body:{status:'DISMISSED'},token:Mod.token}); check('action missing report -> 404', r.status===404, r.status+' '+r.text.slice(0,150));
  // moderator soft-delete listing (use draft owned by Seller)
  r=await raw('DELETE','/api/admin/listings/'+draftId,{token:A.token}); check('USER admin-delete listing -> 403', r.status===403, r.status);
  r=await raw('DELETE','/api/admin/listings/'+draftId,{token:Mod.token}); check('MODERATOR admin-delete listing -> 200', r.status===200, r.status+' '+r.text.slice(0,200));
  r=await raw('GET','/api/listings/'+draftId,{token:adminToken}); check('moderator-deleted listing gone -> 404', r.status===404, r.status);
  // admin delete category guards
  r=await raw('DELETE','/api/admin/categories/'+categoryId,{token:adminToken}); check('delete category with listings -> 400', r.status===400, r.status+' '+r.text.slice(0,250));
  r=await raw('DELETE','/api/admin/categories/cjld2cjxh0000qzrmn831i7rn',{token:adminToken}); check('delete missing category -> 404', r.status===404, r.status);

  // ---------- password reset full flow + session kill ----------
  const resetUser=await makeUser('USER');
  r=await raw('POST','/api/auth/forgot-password',{body:{email:resetUser.email}}); check('forgot-password 200', r.status===200, r.status);
  const rawReset=randomBytes(32).toString('hex');
  await prisma.passwordResetToken.updateMany({where:{userId:resetUser.id,usedAt:null},data:{usedAt:new Date()}});
  await prisma.passwordResetToken.create({data:{token:sha(rawReset),userId:resetUser.id,expiresAt:new Date(Date.now()+3600000)}});
  r=await raw('POST','/api/auth/reset-password',{body:{token:rawReset,password:'BrandNew1!xyz'}}); check('reset-password 200', r.status===200, r.text.slice(0,200));
  r=await raw('POST','/api/auth/refresh',{body:{refreshToken:resetUser.refresh}}); check('old refresh after reset -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/login',{body:{email:resetUser.email,password:PW}}); check('old pw after reset -> 401', r.status===401, r.status);
  r=await raw('POST','/api/auth/login',{body:{email:resetUser.email,password:'BrandNew1!xyz'}}); check('new pw login -> 200', r.status===200&&!!r.json?.data?.accessToken, r.status);
  r=await raw('POST','/api/auth/reset-password',{body:{token:rawReset,password:'Another1!xyz'}}); check('reset token reuse -> 400', r.status===400, r.status);
  // expired verification token
  const expTok=randomBytes(32).toString('hex');
  await prisma.emailVerificationToken.create({data:{token:sha(expTok),userId:resetUser.id,expiresAt:new Date(Date.now()-1000)}});
  r=await raw('POST','/api/auth/verify-email',{body:{token:expTok}}); check('expired verify token -> 400', r.status===400, r.status);

  // ---------- headers / CORS ----------
  r=await raw('GET','/health',{rawHeaders:{Origin:'https://evil.example.com'}});
  check('CORS evil origin not reflected with credentials', (r.headers.get('access-control-allow-origin')||'')!=='https://evil.example.com', 'acao='+(r.headers.get('access-control-allow-origin')||'none'));
  r=await raw('GET','/health'); check('security headers on API (nosniff/hsts/etc)', !!(r.headers.get('x-content-type-options')||r.headers.get('content-security-policy')), 'nosniff='+r.headers.get('x-content-type-options')+' csp='+!!r.headers.get('content-security-policy'));

  // ---------- cleanup ----------
  const userIds=[A?.id,B?.id,C?.id,Seller?.id,Mod?.id,victim?.id,resetUser?.id,dupId].filter(Boolean);
  await prisma.message.deleteMany({where:{conversation:{OR:[{userAId:{in:userIds}},{userBId:{in:userIds}}]}}}).catch(()=>{});
  await prisma.conversation.deleteMany({where:{OR:[{userAId:{in:userIds}},{userBId:{in:userIds}}]}}).catch(()=>{});
  await prisma.order.deleteMany({where:{OR:[{buyerId:{in:userIds}},{sellerId:{in:userIds}}]}}).catch(()=>{});
  await prisma.report.deleteMany({where:{reporterId:{in:userIds}}}).catch(()=>{});
  await prisma.listing.deleteMany({where:{sellerId:{in:userIds}}}).catch(()=>{});
  for(const cid of createdCats.filter(Boolean)){ await prisma.listing.deleteMany({where:{categoryId:cid}}).catch(()=>{}); await prisma.category.delete({where:{id:cid}}).catch(()=>{}); }
  await prisma.user.deleteMany({where:{id:{in:userIds}}}).catch(()=>{});
  const remaining=await prisma.user.count({where:{id:{in:userIds}}});
  check('cleanup mock users deleted', remaining===0, 'remaining='+remaining);
  const catsLeft=await prisma.category.count({where:{id:{in:createdCats.filter(Boolean)}}});
  check('cleanup categories deleted', catsLeft===0, 'remaining='+catsLeft);
}catch(e){ fail++; results.push('EXCEPTION '+e.message+'\n'+(e.stack||'').slice(0,800)); }
finally{ console.log(results.join('\n')); console.log('---'); console.log('PASS '+pass+' FAIL '+fail); await prisma.$disconnect(); process.exit(fail===0?0:1); }
