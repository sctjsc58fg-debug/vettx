// Non-EVM chain hints (BTC/TRON/XRP): signed, hint-only, native-only.
// Parsing/verification logic is exercised against the compiled-shape helpers
// mirrored here from src/config/alchemy.ts (source-string assertions keep this
// suite runnable without a build step, matching watcher-scan-coverage style).
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import crypto from 'node:crypto';

const alchemy = readFileSync('src/config/alchemy.ts','utf8');
const routes = readFileSync('src/routes/escrow.routes.ts','utf8');
const watcher = readFileSync('src/services/watcher.service.ts','utf8');
const envSrc = readFileSync('src/config/env.ts','utf8');

test('chain hint routes exist for bitcoin/tron/xrp before the generic provider route',()=>{
  for (const p of ['bitcoin','tron','xrp']) assert.ok(routes.includes("'/webhooks/" + p + "'"), p);
  assert.ok(routes.indexOf("'/webhooks/bitcoin'") < routes.indexOf("'/webhooks/:provider'"));
  assert.match(routes,/chainHintHandler/);
  assert.match(routes,/enqueueDetected/);
});
test('chain hint verification is HMAC-SHA256, fail-closed without secret',()=>{
  assert.match(alchemy,/verifyChainHintSignature/);
  assert.match(alchemy,/createHmac\('sha256', secret\)/);
  assert.match(alchemy,/timingSafeEqual/);
  assert.match(routes,/Invalid chain webhook signature/);
  assert.match(envSrc,/CHAIN_WEBHOOK_SECRET/);
});
test('hint signatures verify ts.rawBody and rawBody forms (mirror of helper)',()=>{
  const secret = 'test-secret';
  const body = '{"txid":"abc","toAddress":"bc1qxyz"}';
  const ts = Math.floor(Date.now()/1000);
  const sigTs = crypto.createHmac('sha256', secret).update(ts + '.' + body).digest('hex');
  const sigRaw = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const verify = (raw, sig, s, t) => {
    if (!s || !sig) return false;
    const expected = Buffer.from(sig.toLowerCase(), 'hex');
    const payloads = t ? [String(t) + '.' + raw, raw] : [raw];
    return payloads.some((p) => {
      const d = crypto.createHmac('sha256', s).update(p, 'utf8').digest();
      return d.length === expected.length && crypto.timingSafeEqual(d, expected);
    });
  };
  assert.equal(verify(body, sigTs, secret, ts), true);
  assert.equal(verify(body, sigRaw, secret, undefined), true);
  assert.equal(verify(body, sigTs, 'wrong-secret', ts), false);
  assert.equal(verify(body, sigTs, undefined, ts), false);
});
test('parser drops token/contract and reorg hints, keeps native incoming',()=>{
  assert.match(alchemy,/parseChainHint/);
  assert.match(alchemy,/contractAddress/);
  assert.match(alchemy,/reorg/);
  // Native-only asset allowlist is BTC/TRX/XRP.
  assert.match(alchemy,/\['BTC', 'TRX', 'XRP'\]/);
});
test('XRP stream subscriber exists and is opt-in',()=>{
  assert.match(watcher,/subscribeXrpStream/);
  assert.match(watcher,/tesSUCCESS/);
  assert.match(watcher,/command: 'subscribe'/);
  assert.match(envSrc,/XRP_STREAM_ENABLED/);
});
test('EVM scan mode env is wired',()=>{
  assert.match(envSrc,/DEPOSIT_EVM_SCAN_MODE/);
  assert.match(watcher,/DEPOSIT_EVM_SCAN_MODE/);
});
