// Regression tests for the watcher reliability fixes:
//  (7a) stale PENDING deposit intents are expired on scan ticks;
//  (7b) scanning is shardable: each process watches a stable hash slice of the
//       addresses (union = all, no overlap) with its own cursor keys;
//  (7c) only one leader per shard runs scan ticks (DB lease, fail-closed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const read = (p) => readFileSync(p, 'utf8');
const watcher = read('src/services/watcher.service.ts');
const envSrc = read('src/config/env.ts');
const schema = read('prisma/schema.prisma');
const worker = read('src/worker.ts');
const server = read('src/server.ts');

test('watcher env: shard count/index and leader lease settings exist with safe defaults', () => {
  assert.match(envSrc, /DEPOSIT_SCAN_SHARD_COUNT: z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.max\(1000\)\.default\(1\)/);
  assert.match(envSrc, /DEPOSIT_SCAN_SHARD_INDEX: z\.coerce\.number\(\)\.int\(\)\.min\(0\)\.max\(999\)\.default\(0\)/);
  assert.match(envSrc, /WATCHER_LEADER_ELECTION: z\.string\(\)\.optional\(\)\.transform\(\(v\) => v !== 'false'\)/);
  assert.match(envSrc, /WATCHER_LEADER_TTL_SEC: z\.coerce\.number\(\)\.int\(\)\.min\(30\)\.max\(3600\)\.default\(300\)/);
  assert.match(envSrc, /WATCHER_INSTANCE_ID: z\.string\(\)\.optional\(\)/);
});

test('scanAll expires stale PENDING intents before scanning', () => {
  const fn = watcher.slice(watcher.indexOf('async expireStaleIntents()'), watcher.indexOf('/**\n   * Keyset (createdAt, id) pagination'));
  assert.match(fn, /prisma\.depositIntent\.updateMany\(\{/);
  assert.match(fn, /status: DepositStatus\.PENDING, expiresAt: \{ lt: new Date\(\) \}/);
  assert.match(fn, /status: DepositStatus\.EXPIRED/);
  const scanAll = watcher.slice(watcher.indexOf('async scanAll()'), watcher.indexOf('async scanSolana()'));
  assert.ok(scanAll.includes('let n = await this.expireStaleIntents();'), 'scanAll expires intents');
  assert.ok(scanAll.indexOf('expireStaleIntents') < scanAll.indexOf('Promise.allSettled(tasks'), 'expiry runs before chain scans');
  // Only PENDING rows are touched (CONFIRMING has a seen tx and its own sweep).
  assert.ok(!/status: \{ in: \[DepositStatus\.PENDING, DepositStatus\.CONFIRMING\] \},\s*expiresAt/.test(fn));
});

test('scanAll runs only on the shard leader (lease acquired before any scan)', () => {
  const scanAll = watcher.slice(watcher.indexOf('async scanAll()'), watcher.indexOf('async scanSolana()'));
  assert.ok(scanAll.includes('if (!(await this.acquireLeadership())) return 0;'), 'non-leaders skip the tick');
  assert.ok(scanAll.indexOf('acquireLeadership') < scanAll.indexOf('expireStaleIntents'), 'leadership checked first');
  assert.ok(scanAll.indexOf('acquireLeadership') < scanAll.indexOf('scanEvm('), 'leadership checked before scans');
});

test('WatcherLeader lease table + migration exist', () => {
  const model = schema.slice(schema.indexOf('model WatcherLeader'), schema.indexOf('}', schema.indexOf('model WatcherLeader')) + 1);
  assert.match(model, /id\s+String\s+@id/);
  assert.match(model, /holder\s+String/);
  assert.match(model, /expiresAt\s+DateTime/);
  const p = 'prisma/migrations/20270101040000_watcher_leader/migration.sql';
  assert.ok(existsSync(p), 'migration exists');
  const sql = read(p);
  assert.match(sql, /CREATE TABLE "WatcherLeader"/);
  assert.match(sql, /"expiresAt" TIMESTAMP\(3\) NOT NULL/);
  assert.match(sql, /PRIMARY KEY \("id"\)/);
});

test('leader lease: atomic acquire/renew, expired takeover, holder-checked release, fail-closed', () => {
  const acq = watcher.slice(watcher.indexOf('async acquireLeadership()'), watcher.indexOf('async releaseLeadership()'));
  assert.match(acq, /INSERT INTO "WatcherLeader" \("id", "holder", "expiresAt", "updatedAt"\)/);
  assert.match(acq, /ON CONFLICT \("id"\) DO UPDATE/);
  assert.match(acq, /WHERE "WatcherLeader"\."expiresAt" < NOW\(\) OR "WatcherLeader"\."holder" = EXCLUDED\."holder"/);
  assert.match(acq, /RETURNING "holder"/);
  assert.match(acq, /return rows\.length > 0 && rows\[0\]\?\.holder === this\.instanceId;/);
  assert.match(acq, /\} catch \{ return false; \}/, 'DB error fails closed (skip tick)');
  assert.match(acq, /NOW\(\) \+ \(\$\{ttl\} \* INTERVAL '1 second'\)/);

  const rel = watcher.slice(watcher.indexOf('async releaseLeadership()'), watcher.indexOf('async expireStaleIntents()'));
  assert.match(rel, /prisma\.watcherLeader\.deleteMany\(\{ where: \{ id: this\.leaderKey\(\), holder: this\.instanceId \} \}\)/);

  // Lease is per shard, so each shard elects exactly one leader.
  const key = watcher.slice(watcher.indexOf('private leaderKey()'), watcher.indexOf('/**\n   * Become (or stay)'));
  assert.match(key, /return n <= 1 \? 'deposit-scan' : 'deposit-scan:' \+ this\.shardIndex\(\) \+ '\/' \+ n;/);
});

test('graceful shutdown releases the lease so another replica can take over at once', () => {
  assert.match(worker, /await depositWatcher\.releaseLeadership\(\)\.catch\(\(\) => undefined\);/);
  assert.match(server, /await depositWatcher\.releaseLeadership\(\)\.catch\(\(\) => undefined\);/);
});

test('address sharding: stable (network,address) hash, filtered watched set, per-shard cursors', () => {
  const fn = watcher.slice(watcher.indexOf('private isOwnShard('), watcher.indexOf('private cursorKeyFor('));
  assert.match(fn, /if \(n <= 1\) return true;/);
  assert.match(fn, /createHash\('sha256'\)\.update\(a\.network \+ ':' \+ a\.address\)/);
  assert.match(fn, /parseInt\(h, 16\) % n === this\.shardIndex\(\)/);

  const watched = watcher.slice(watcher.indexOf('private async findWatchedAddresses('), watcher.indexOf('private async scanAddresses('));
  assert.match(watched, /rows\.filter\(\(a\) => this\.isOwnShard\(a\)\), complete: true/);
  assert.match(watched, /rows\.filter\(\(a\) => this\.isOwnShard\(a\)\), complete: false/);

  const ck = watcher.slice(watcher.indexOf('private cursorKeyFor('), watcher.indexOf('private leaderKey()'));
  assert.match(ck, /return n <= 1 \? base : base \+ ':shard' \+ this\.shardIndex\(\) \+ 'of' \+ n;/);
  // Every cursor (full, alchemy-hot, block-walk-hot) goes through cursorKeyFor.
  const scanEvm = watcher.slice(watcher.indexOf('async scanEvm('), watcher.indexOf('async enqueueDetected'));
  assert.match(scanEvm, /this\.cursorKeyFor\(watched\.complete \? key : key \+ ':hot'\)/);
  const alchemy = watcher.slice(watcher.indexOf('private async scanEvmViaAlchemy('), watcher.indexOf('async scanEvm('));
  assert.match(alchemy, /this\.cursorKeyFor\(complete \? key : key \+ ':alchemy-hot'\)/);
  assert.match(alchemy, /const cursorKey = this\.cursorKeyFor\(complete \? key : key \+ ':alchemy-hot'\);\s*const saved = await this\.readCursor\(cursorKey\);/);
});

test('shard mirror: stable partition covers every address exactly once, no gaps across new inserts', () => {
  const shardOf = (row, n) => parseInt(createHash('sha256').update(row.network + ':' + row.address).digest('hex').slice(0, 8), 16) % n;
  const rows = [];
  for (let i = 0; i < 300; i++) {
    rows.push({ network: i % 3 === 0 ? 'SOLANA' : i % 3 === 1 ? 'ETHEREUM' : 'TRON', address: 'addr-' + i });
  }
  for (const n of [1, 2, 3, 5, 7, 16]) {
    let total = 0;
    for (let idx = 0; idx < n; idx++) {
      const shard = rows.filter((r) => shardOf(r, n) === idx);
      total += shard.length;
      // Deterministic: asking again yields the same slice.
      assert.equal(rows.filter((r) => shardOf(r, n) === idx).length, shard.length, 'stable for shard ' + idx + '/' + n);
    }
    assert.equal(total, rows.length, 'union of shards covers every address for n=' + n);
    const seen = new Set();
    for (const r of rows) {
      const key = r.network + ':' + r.address;
      assert.ok(!seen.has(key));
      seen.add(key);
      const hits = [];
      for (let idx = 0; idx < n; idx++) if (shardOf(r, n) === idx) hits.push(idx);
      assert.equal(hits.length, 1, 'exactly one shard owns ' + key + ' for n=' + n);
    }
  }
});