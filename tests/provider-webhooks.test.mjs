// Provider webhook receivers: Alchemy BTC Address Activity + QuickNode X-QN-*.
// Source-string assertions (same style as watcher-scan-coverage) plus a live
// crypto mirror of the QuickNode verification scheme.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import crypto from 'node:crypto';

const alchemy = readFileSync('src/config/alchemy.ts','utf8');
const routes = readFileSync('src/routes/escrow.routes.ts','utf8');
const sync = readFileSync('scripts/alchemy-webhook-sync.mjs','utf8');
const envSrc = readFileSync('src/config/env.ts','utf8');
const compose = readFileSync('docker-compose.yml','utf8');

test('Alchemy BTC networks are mapped and selectable by BTC_NETWORK',()=>{
  assert.match(alchemy,/BITCOIN_MAINNET/);
  assert.match(alchemy,/BITCOIN_TESTNET4/);
  assert.match(alchemy,/alchemyNotifyNetworkFor/);
  assert.match(sync,/BITCOIN_TESTNET4/);
  assert.match(sync,/BITCOIN_MAINNET/);
});
test('BTC activity branch: incoming + positive net only, removed dropped',()=>{
  assert.match(routes,/ADDRESS_ACTIVITY_BTC/);
  assert.match(routes,/direction.*incoming/);
  assert.match(routes,/netValue/);
  assert.match(routes,/txid/);
});
test('QuickNode route exists before generic provider route, X-QN-* verified',()=>{
  assert.ok(routes.includes("'/webhooks/quicknode'"));
  assert.ok(routes.indexOf("'/webhooks/quicknode'") < routes.indexOf("'/webhooks/:provider'"));
  assert.match(routes,/x-qn-signature/);
  assert.match(routes,/x-qn-nonce/);
  assert.match(alchemy,/verifyQuickNodeSignature/);
  assert.match(alchemy,/parseQuickNodeHints/);
  assert.match(envSrc,/QUICKNODE_WEBHOOK_SECRET/);
});
test('QuickNode signature scheme mirror (nonce+timestamp+rawBody, no separators)',()=>{
  const secret='qn-token-utf8';
  const nonce='n-123'; const ts='1735613672'; const body='{"ok":true}';
  const sig=crypto.createHmac('sha256',secret).update(Buffer.concat([Buffer.from(nonce,'latin1'),Buffer.from(ts,'latin1'),Buffer.from(body,'utf8')])).digest('hex');
  const verify=(raw,n,t,s,sec)=>{
    if(!sec||!n||!t||!s||!/^[0-9a-fA-F]{64}$/.test(s)) return false;
    const content=Buffer.concat([Buffer.from(n,'latin1'),Buffer.from(t,'latin1'),Buffer.from(raw,'utf8')]);
    const expected=crypto.createHmac('sha256',sec).update(content).digest();
    const got=Buffer.from(s.toLowerCase(),'hex');
    return got.length===expected.length && crypto.timingSafeEqual(got,expected);
  };
  assert.equal(verify(body,nonce,ts,sig,secret),true);
  assert.equal(verify(body,nonce,ts,sig.toUpperCase(),secret),true);
  assert.equal(verify(body+'x',nonce,ts,sig,secret),false);
  assert.equal(verify(body,nonce,ts,sig,''),false);
  assert.equal(verify(body,'',ts,sig,secret),false);
});
test('compose passes provider webhook env to api+worker (not signer)',()=>{
  assert.match(compose,/QUICKNODE_WEBHOOK_SECRET/);
  assert.match(compose,/ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON/);
  assert.match(compose,/CHAIN_WEBHOOK_SECRET/);
  // signer block must NOT receive the webhook secrets (they would leak custody-side)
  const signer=compose.slice(compose.indexOf('  signer:'));
  const worker=signer.slice(signer.indexOf('  worker:'));
  assert.doesNotMatch(signer.slice(0,signer.indexOf('  worker:')),/QUICKNODE_WEBHOOK_SECRET[^\n]*:-/);
  assert.match(worker,/QUICKNODE_WEBHOOK_SECRET/);
});
test('Makefile runs fuzz inside docker against the compose network',()=>{
  const mk=readFileSync('Makefile','utf8');
  assert.match(mk,/fuzz:/);
  assert.match(mk,/API_BASE=http:\/\/api:3000/);
});
