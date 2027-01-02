// Regression: signer default limits must cover pool denominations + fees,
// pool payouts attributed per-user (not '__pool__'), XMR pool address via
// wallet RPC (never deriveKeys placeholder), XRP tx_json.hash.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const authz = read('src/signer/authorization.ts');
const chains = read('src/signer/chains.ts');
const server = read('src/signer/server.ts');
const networksTs = read('src/config/networks.ts');
function dec(v){ const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v).trim()); const neg=m[1]==='-'; let out=BigInt(m[2])*10n**18n+BigInt(((m[3]??'')+'000000000000000000').slice(0,18)||'0'); return neg?-out:out; }
function defaultsBlock(name){ const m = authz.match(new RegExp('export const ' + name + '[^=]*=\\s*\\{([^}]*)\\}')); assert.ok(m, name); const out = {}; for (const mm of m[1].matchAll(/(\w+):\s*'([^']+)'/g)) out[mm[1]] = mm[2]; return out; }
const FEES = { BTC:'0.00001', ETH:'0.0001', BNB:'0.0001', SOL:'0.0005', TRX:'0.3', XRP:'0.001', XMR:'0.0001' };
const DENOMS = { BTC:['0.001','0.01','0.1'], ETH:['0.01','0.1','1'], BNB:['0.01','0.1','1'], SOL:['0.1','1','10'], TRX:['10','100','1000'], XRP:['10','100','1000'], XMR:['0.1','1','10'] };
test('issue1: 0.1 ETH sweep (0.1001) and every denomination+fee fit auto-approve', () => {
  const auto = defaultsBlock('DEFAULT_AUTO_APPROVE');
  assert.ok(dec(auto.ETH) >= dec('0.1') + dec(FEES.ETH), 'ETH auto-approve covers 0.1+fee sweep');
  for (const [asset, ds] of Object.entries(DENOMS)) {
    const maxD = ds.map(dec).sort((x,y)=>x<y?1:-1)[0];
    assert.ok(dec(auto[asset]) >= maxD + dec(FEES[asset]), asset + ' auto-approve covers max denomination + fee');
  }
});
test('issue1: daily defaults cover pool activity per asset', () => {
  const g = defaultsBlock('DEFAULT_DAILY_GLOBAL'); const u = defaultsBlock('DEFAULT_DAILY_USER');
  for (const [asset, ds] of Object.entries(DENOMS)) {
    const maxD = ds.map(dec).sort((x,y)=>x<y?1:-1)[0];
    assert.ok(dec(g[asset]) >= maxD, asset + ' global daily >= largest denomination');
    assert.ok(dec(u[asset]) >= maxD, asset + ' per-user daily >= largest denomination');
  }
  assert.ok(dec(u.BTC) > dec('0.02'), 'BTC per-user daily no longer 0.02 platform cap');
});
test('issue1: pool sends exempt from auto-approve, non-pool sends still gated', () => {
  assert.match(authz, /isPoolCorrelation\(correlationId\)/);
  assert.ok(authz.includes('!isPoolCorrelation(correlationId) && amountBig > auto'), 'pool exempt at both gates');
  assert.match(authz, /verifySendRecord\(p, correlationId\)/);
});
test('issue2: pool payout daily scope attributed to payout owner', () => {
  assert.match(authz, /dailyScopeUserId/);
  assert.match(authz, /businessDb\.poolPayout\.findUnique/);
  assert.match(authz, /reserveInTx\(tx, p, day, amountBig, await dailyScopeUserId\(p, correlationId\)\)/);
  assert.match(authz, /checkDailyLimits\(p, new Date\(\), correlationId\)/);
});
test('issue3a: XMR pool address via wallet RPC, never placeholder', () => {
  assert.match(authz, /xmrWalletRpcEndpoint/);
  assert.match(authz, /address_index: 0/);
  assert.match(authz, /XMR_DERIVE_VIA_WALLET_RPC/);
  assert.match(server, /xmrPoolAddress/);
  const monoBranch = authz.slice(authz.indexOf('network === Network.MONERO'), authz.indexOf('} else {', authz.indexOf('network === Network.MONERO')));
  assert.ok(!monoBranch.includes('deriveKeys(master'), 'no deriveKeys call in MONERO pool branch');
  assert.ok(authz.includes('const walletRpc = xmrWalletRpcEndpoint(envLike)'), 'wallet RPC endpoint resolved in MONERO branch');
  assert.ok(server.includes('network === Network.MONERO'), 'derive-address special-cases MONERO');
  assert.ok(server.includes('xmrPoolAddress(process.env)'), 'derive-address uses wallet RPC for MONERO');
  const deriveSlice = server.slice(server.indexOf("app.post('/v1/derive-address'"), server.indexOf("app.post('/v1/derive-address'") + 1400);
  const monoIdx = deriveSlice.indexOf('network === Network.MONERO');
  const dkIdx = deriveSlice.indexOf('deriveKeys(');
  assert.ok(monoIdx >= 0 && dkIdx > monoIdx && deriveSlice.slice(0, dkIdx).includes('return { address, network, asset, index };'), 'MONERO returns wallet-RPC address before any deriveKeys call');
});
test('issue3b: XRP tx_json.hash', () => {
  assert.ok(chains.includes('result?.tx_json?.hash'));
  assert.ok(chains.includes('signed.hash'));
});
test('compose defaults sanity', () => {
  const compose = read('docker-compose.yml');
  assert.ok(compose.includes('SIGNER_AUTO_APPROVE_ETH:-10'));
  assert.ok(compose.includes('SIGNER_DAILY_USER_MAX_BTC:-1'));
});
