// Regression: lot 6 easy optimisations (no behavior change, bounded caches).
//  - BIP39 seed cached + per-network lazy derivation in deriveKeys
//  - ADDRESS_BLOCKLIST parsed once per raw value/network
//  - ASSET_USD_PRICES_JSON parsed once per raw value
//  - old terminal BackgroundJob rows purged by the reconcile leader
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const address = read('src/utils/address.ts');
const screen = read('src/utils/screen.ts');
const caps = read('src/utils/withdrawalCaps.ts');
const jobs = read('src/services/job.service.ts');
const envSrc = read('src/config/env.ts');
const compose = read('docker-compose.yml');
const envEx = read('.env.example');

test('deriveKeys caches the BIP39 seed and derives HD/Solana branches lazily', () => {
  const seedFn = address.slice(address.indexOf('const bip39SeedCache'), address.indexOf('function hmacKey'));
  assert.ok(seedFn.includes('new Map<string, Buffer>()'), 'bounded seed cache');
  assert.ok(seedFn.includes('bip39SeedCache.get(key)') && seedFn.includes('bip39SeedCache.set(key, seed)'), 'seed cache hit/store');
  assert.ok(seedFn.includes('BIP39_SEED_CACHE_MAX') && seedFn.includes('bip39SeedCache.delete(oldest)'), 'cache is bounded');
  const derive = address.slice(address.indexOf('export function deriveKeys('), address.indexOf('export function deriveRealAddress('));
  assert.ok(derive.includes('let evmPkBuf: Buffer | undefined;') && derive.includes('const evmBuf = ()'), 'EVM path derived on demand');
  assert.ok(derive.includes('const btcBuf = ()') && derive.includes('const xrpBuf = ()') && derive.includes('const solKeypair = ()'), 'per-chain derivations lazy');
  assert.ok(derive.includes('get evmPrivateKey()') && derive.includes('get solKeypair()'), 'DerivedKeys fields remain available lazily');
  assert.ok(!derive.includes('const evmNode = master.derive'), 'no eager three-chain derivation');
  assert.ok(!derive.includes('const solKeypair = Keypair.fromSeed'), 'no eager Solana keypair');
});

test('screenAddress caches parsed ADDRESS_BLOCKLIST per network/raw value', () => {
  assert.ok(screen.includes('const blocklistCache = new Map<Network, Set<string>>();'), 'canonical blocklist cache');
  assert.ok(screen.includes('if (raw !== blocklistRawCache)'), 'invalidates when env changes');
  const fn = screen.slice(screen.indexOf('export function screenAddress('));
  assert.ok(fn.includes('const blocked = blockedAddresses(network);'), 'uses cached set');
  assert.ok(!fn.includes(".split(',')") && !fn.includes('.map('), 'no split/canonicalise per screen call');
});

test('assetUsdPrice caches the parsed ASSET_USD_PRICES_JSON table', () => {
  const loader = caps.slice(caps.indexOf('let assetUsdRawCache'), caps.indexOf('export interface CapCheck'));
  assert.ok(loader.includes('if (raw === assetUsdRawCache) return assetUsdTable;'), 'cache by raw value');
  assert.ok(loader.includes('JSON.parse(raw)'), 'JSON parsed in loader');
  const fn = caps.slice(caps.indexOf('export function assetUsdPrice('), caps.indexOf('export interface CapCheck'));
  assert.ok(fn.includes('loadAssetUsdTable(raw).get(String(asset)) ?? null'), 'lookup uses cached table');
  assert.ok(!fn.includes('JSON.parse'), 'no JSON.parse per price lookup');
});

test('old terminal BackgroundJob rows are purged periodically by the reconcile leader', () => {
  assert.ok(envSrc.includes('JOB_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(30)'), 'env setting present');
  const purge = jobs.slice(jobs.indexOf('async purgeOldJobs('), jobs.indexOf('async drain('));
  assert.ok(purge.includes('if (!days || days <= 0) return 0;'), '0 disables');
  assert.ok(purge.includes('if (now - this.lastPurgeAt < 60 * 60_000) return 0;'), 'hourly throttle');
  assert.ok(purge.includes("where: { status: { in: ['DONE', 'DEAD'] }, updatedAt: { lt: cutoff } }"), 'only old DONE/DEAD rows');
  const rec = jobs.slice(jobs.indexOf('async reconcile()'), jobs.indexOf('export const jobService'));
  assert.ok(rec.includes('await this.purgeOldJobs()'), 'reconcile purges');
  assert.ok(compose.split('JOB_RETENTION_DAYS').length >= 3, 'compose passes the setting to api + worker');
  assert.ok(envEx.includes('JOB_RETENTION_DAYS=30'), 'documented in .env.example');
});
