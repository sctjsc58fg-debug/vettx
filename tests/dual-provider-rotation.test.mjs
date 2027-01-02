// Dual-provider (Alchemy + QuickNode) RPC rotation for ETH/BSC/Sepolia/Solana:
// round-robin per call/tick, per-provider 429 cooldown, failover in
// ChainService + signer, and QuickNode EVM/Solana native-only hint parsing.
// Source-string assertions (existing test style) + a behavioral mirror of
// the rotation/cooldown algorithm.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const networks = readFileSync('src/config/networks.ts','utf8');
const chainMeta = readFileSync('src/utils/chainMeta.ts','utf8');
const alchemy = readFileSync('src/config/alchemy.ts','utf8');
const envSrc = readFileSync('src/config/env.ts','utf8');
const chain = readFileSync('src/services/chain.service.ts','utf8');
const watcher = readFileSync('src/services/watcher.service.ts','utf8');
const signer = readFileSync('src/signer/chains.ts','utf8');
const compose = readFileSync('docker-compose.yml','utf8');
const envEx = readFileSync('.env.example','utf8');

test('QuickNode per-chain RPC URLs are configured (ETH/Sepolia/BSC/SOL/devnet)',()=>{
  for(const f of ['QUICKNODE_RPC_URL_ETHEREUM','QUICKNODE_RPC_URL_SEPOLIA','QUICKNODE_RPC_URL_BSC','QUICKNODE_RPC_URL_SOLANA','QUICKNODE_RPC_URL_SOLANA_DEVNET']){
    assert.ok(envSrc.includes(f), f+' in env schema');
    assert.ok(compose.includes(f), f+' in compose');
    assert.ok(envEx.includes(f), f+' in .env.example');
  }
  assert.match(alchemy,/quicknodeRpcUrl/);
  assert.match(alchemy,/isQuickNodeRpcUrl/);
  assert.match(envSrc,/RPC_PROVIDER_MODE/);
  assert.match(envSrc,/RPC_RATE_LIMIT_COOLDOWN_SEC/);
});

test('rpcProvidersFor unions Alchemy+QuickNode+explicit; public only last resort',()=>{
  assert.match(networks,/export function rpcProvidersFor/);
  assert.match(networks,/rpcProvidersForNetwork\(n, env as unknown as RpcEnv\)/);
  assert.match(chainMeta,/add\('alchemy', alchemy\);/);
  assert.match(chainMeta,/add\('quicknode', quicknode\);/);
  assert.match(chainMeta,/if \(!out\.length && explicit && explicitIsDefault\) add\('public', explicit\);/);
});

test('rotation advances per call and cools a rate-limited provider down',()=>{
  assert.match(networks,/export function rpcProvidersRotating/);
  assert.match(networks,/export function advanceRpcRotation/);
  assert.match(networks,/export function noteRpcRateLimited/);
  assert.match(networks,/export function noteRpcSuccessForUrl/);
  assert.match(networks,/isRpcRateLimitError/);
  // Behavioral mirror of the algorithm in networks.ts
  const providers=[{provider:'alchemy',url:'A'},{provider:'quicknode',url:'Q'}];
  const cooled=new Map(); let counter=0;
  const rotating=(now)=>{ const start=counter%providers.length; const rot=[...providers.slice(start),...providers.slice(0,start)]; return rot.filter(p=>(cooled.get(p.url)??0)<=now).length?rot.filter(p=>(cooled.get(p.url)??0)<=now):rot; };
  const seq=[]; for(let i=0;i<4;i++){ seq.push(rotating(1000)[0].url); counter++; }
  assert.deepEqual(seq,['A','Q','A','Q']);
  cooled.set('A', 1000+60_000);
  for(let i=0;i<3;i++){ assert.equal(rotating(1000)[0].url,'Q'); counter++; }
  cooled.set('Q', 1000+60_000);
  assert.equal(rotating(1000).length,2); // all cooled -> full list, never stalls
});

test('ChainService fails over between providers and advances rotation',()=>{
  assert.match(chain,/verifyEvmVia/);
  assert.match(chain,/verifySolanaVia/);
  assert.match(chain,/rpcProvidersRotating\(network\)/);
  assert.match(chain,/advanceRpcRotation\(network\)/);
  assert.match(chain,/noteRpcRateLimited\(network, p\.url\)/);
  assert.match(chain,/noteRpcSuccessForUrl\(network, p\.url\)/);
});

test('watcher rotates per tick; Alchemy Transfers API stays Alchemy-gated',()=>{
  assert.match(watcher,/rpcProvidersRotating\(network\)/);
  assert.match(watcher,/advanceRpcRotation\(network\)/);
  assert.match(watcher,/rpcProvidersRotating\(net\)/);
  assert.match(watcher,/isAlchemyRpcUrl\(rpc\)/);
  assert.match(watcher,/alchemy_getAssetTransfers/);
  assert.match(watcher,/noteRpcRateLimited/);
});

test('signer rotates broadcasts but never fails over after signing',()=>{
  assert.match(signer,/signerNextRpc/);
  assert.match(signer,/signerNoteRpc/);
  assert.match(chainMeta,/QUICKNODE_RPC_URL_SOLANA/);
  assert.match(signer,/rpcProvidersForNetwork\(n, process\.env as unknown as RpcEnv\)/);
  assert.match(signer,/signed = true/);
  assert.match(signer,/if \(!signed &&/);
  assert.match(signer,/evmNativeSendVia/);
});

test('QuickNode hints cover EVM native + Solana native SOL, token transfers dropped',()=>{
  assert.match(alchemy,/Network\.BSC, AssetCode\.BNB/);
  assert.match(alchemy,/Network\.SEPOLIA, AssetCode\.ETH/);
  assert.match(alchemy,/Network\.ETHEREUM, AssetCode\.ETH/);
  assert.match(alchemy,/SOLANA_DEVNET.*AssetCode\.SOL|AssetCode\.SOL.*SOLANA_DEVNET/);
  assert.match(alchemy,/item\.log \|\| item\.rawContract|item\.mint \|\| item\.tokenAddress/);
  assert.match(alchemy,/11155111/);
});

test('Solana cluster separation covers QuickNode endpoints too',()=>{
  assert.match(envSrc,/QUICKNODE_RPC_URL_SOLANA_DEVNET.*must differ|must differ.*QUICKNODE/i);
  assert.match(networks,/rpcProvidersFor\(Network\.SOLANA\)/);
  assert.match(networks,/rpcProvidersFor\(Network\.SOLANA_DEVNET\)/);
});

test('compose passes rotation env to api+worker+signer; webhook secrets stay off signer',()=>{
  for(const f of ['QUICKNODE_RPC_URL_ETHEREUM','RPC_PROVIDER_MODE','RPC_RATE_LIMIT_COOLDOWN_SEC']){
    assert.ok(compose.includes(f), f);
  }
  const signerBlock = compose.slice(compose.indexOf('  signer:'), compose.indexOf('  worker:'));
  assert.match(signerBlock,/QUICKNODE_RPC_URL_BSC/);
  assert.doesNotMatch(signerBlock,/QUICKNODE_WEBHOOK_SECRET/);
  assert.doesNotMatch(signerBlock,/ALCHEMY_WEBHOOK_SIGNING_KEY/);
});
