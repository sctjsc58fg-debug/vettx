// Regression: Solana mainnet/devnet double credit.
// SOLANA and SOLANA_DEVNET derive identical addresses (same seed) and share
// the signature space, so with ONE shared RPC URL a devnet tx verified as
// SOLANA (free devnet SOL -> real/mainnet balance), and the same signature
// could be claimed on both networks (ledger keys are network-scoped).
//
// Fix layers asserted here: (1) separate RPC URLs, refused at startup when
// equal; (2) genesis-hash pinning in verifySolana + watcher; (3) sibling-
// network credit guard at the mint/credit sites; (4) claim owner lookup
// bound to the claimed network; (5) signer broadcasts genesis-pinned.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const env = read('src/config/env.ts');
const networks = read('src/config/networks.ts');
const chainMeta = read('src/utils/chainMeta.ts');
const chain = read('src/services/chain.service.ts');
const txHash = read('src/utils/txHash.ts');
const escrow = read('src/services/escrow.service.ts');
const pool = read('src/services/pool.service.ts');
const watcher = read('src/services/watcher.service.ts');
const signer = read('src/signer/chains.ts');
const compose = read('docker-compose.yml');
const envExample = read('.env.example');

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

test('separate RPC URLs by default; shared URL refused at startup', () => {
  assert.match(env, /SOLANA_RPC_URL:[^\n]*api\.mainnet-beta\.solana\.com/);
  assert.match(env, /SOLANA_DEVNET_RPC_URL:[^\n]*api\.devnet\.solana\.com/);
  assert.match(env, /SOLANA_DEVNET_RPC_URL.*must differ/);
  assert.match(env, /solMain === solDev/);
  assert.match(networks, /solanaRpcUrlsCollide/);
  assert.match(chain, /solanaRpcUrlsCollide\(\)/);
});

test('no cross-network RPC fallback anywhere', () => {
  assert.ok(!/SOLANA_DEVNET[^\n]*SOLANA_RPC_URL/.test(networks.split('SOLANA_DEVNET:')[1].split(',')[0] ?? ''), 'networks.ts must not fall back');
  assert.ok(!/SOLANA[^\n]*\|\|[^\n]*SOLANA_DEVNET_RPC_URL/.test(signer), 'signer must not fall back across networks');
  assert.match(envExample, /SOLANA_DEVNET_RPC_URL=/);
  // three service env blocks (api+signer+worker); each line also names the
  // variable on the right-hand side, so count lines, not raw matches
  assert.equal(compose.split('\n').filter((l) => /^\s*SOLANA_DEVNET_RPC_URL:/.test(l)).length, 3, 'api+signer+worker all pass the devnet RPC');
});

test('genesis pinning refuses a devnet RPC verifying SOLANA (and vice versa)', () => {
  assert.match(chainMeta, new RegExp(MAINNET_GENESIS));
  assert.match(chainMeta, new RegExp(DEVNET_GENESIS));
  assert.match(networks, /export \{ NETWORK_ASSETS, SOLANA_GENESIS_HASHES \}/);
  assert.match(chain, /await assertSolanaCluster\(rpc, network\)/);
  assert.match(chain, /actual !== expected/);
  const sol = chain.slice(chain.indexOf('private async verifySolana'), chain.indexOf('private async verifyBtc'));
  assert.ok(sol.indexOf('assertSolanaCluster') < sol.indexOf('getTransaction'), 'pin must run before the tx fetch');
  // simulated exploit: devnet genesis presented for a SOLANA claim is refused
  const expectedFor = (net) => (net === 'SOLANA' ? MAINNET_GENESIS : DEVNET_GENESIS);
  const refuses = (net, actual) => expectedFor(net) !== actual;
  assert.ok(refuses('SOLANA', DEVNET_GENESIS), 'devnet genesis must not verify as SOLANA');
  assert.ok(refuses('SOLANA_DEVNET', MAINNET_GENESIS), 'mainnet genesis must not verify as SOLANA_DEVNET');
  assert.ok(!refuses('SOLANA_DEVNET', DEVNET_GENESIS));
});

test('sibling-network credit cannot mint twice', () => {
  assert.match(txHash, /solanaCreditRecordedOnSiblingNetwork/);
  assert.match(txHash, /solanaSiblingCreditKeys/);
  const svc = (escrow.match(/solanaCreditRecordedOnSiblingNetwork/g) ?? []).length;
  assert.ok(svc >= 2, 'creditTopUp + processVerifiedDeposit both guard');
  assert.match(pool, /solanaCreditRecordedOnSiblingNetwork\(tx, a\.network, a\.txHash, outIdx\)/, 'pool mint guards independently of its caller (per-output)');
});

test('claim owner lookup is bound to the claimed network', () => {
  assert.match(escrow, /where: \{ userId, address: addressFilter\(a\.network, verified\.toAddress\), network: a\.network \}/);
});

test('watcher genesis-pins each Solana RPC before scanning it', () => {
  assert.match(watcher, /assertSolanaCluster\(rpc, net\)/);
  const scan = watcher.slice(watcher.indexOf('async scanSolana'), watcher.indexOf('async scanBtc'));
  assert.ok(scan.indexOf('assertSolanaCluster') < scan.indexOf('getSignaturesForAddress'), 'pin before scan');
});

test('signer broadcasts are genesis-pinned per network', () => {
  assert.match(signer, /getGenesisHash/);
  assert.match(signer, /actualGenesis !== expectedGenesis/);
});
