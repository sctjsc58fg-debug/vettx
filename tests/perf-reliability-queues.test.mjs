// Regression tests for the signer / job-pipeline performance fixes:
//  (1) signer rate limits split per endpoint and raised (no global 30/min bucket);
//  (5) jobs split into submit vs confirm lanes, per-chain queues, each worker
//      claims only its own (lane, chain);
//  (6) signer broadcasts from the same source address are serialized.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => readFileSync(p, 'utf8');
const signer = read('src/signer/server.ts');
const senderQueueSrc = read('src/signer/senderQueue.ts');
const jobs = read('src/services/job.service.ts');
const worker = read('src/worker.ts');
const escrow = read('src/services/escrow.service.ts');
const pool = read('src/services/pool.service.ts');
const watcher = read('src/services/watcher.service.ts');
const schema = read('prisma/schema.prisma');

// ---------- (1) signer rate limits ----------

test('signer rate limiting is per-route (plugin registered global:false, no global hook)', () => {
  assert.match(signer, /import rateLimit from '@fastify\/rate-limit';/);
  assert.match(signer, /await app\.register\(rateLimit, \{ global: false \}\);/);
  assert.ok(!/global:\s*true/.test(signer), 'no global bucket');
  assert.ok(!signer.includes("app.register(rateLimit, { max:"), 'old global max registration removed');
  const window = signer.slice(signer.indexOf('const RATE_WINDOW'), signer.indexOf('function envRateMax'));
  assert.match(window, /process\.env\.SIGNER_RATE_LIMIT_WINDOW \|\| '1 minute'/);
});

test('signer routes each carry their own raised, env-overridable limit; /health is unlimited', () => {
  const expected = [
    "app.post('/v1/derive-address', rateLimitFor('SIGNER_RATE_LIMIT_DERIVE_MAX', 600)",
    "app.post('/v1/authorize-send', rateLimitFor('SIGNER_RATE_LIMIT_AUTHORIZE_MAX', 300)",
    "app.post('/v1/sign-and-broadcast', rateLimitFor('SIGNER_RATE_LIMIT_BROADCAST_MAX', 120)",
    "app.get('/v1/broadcasts/:correlationId', rateLimitFor('SIGNER_RATE_LIMIT_LOOKUP_MAX', 600)",
    "app.post('/v1/resolve-unknown', rateLimitFor('SIGNER_RATE_LIMIT_RESOLVE_MAX', 60)",
  ];
  for (const needle of expected) assert.ok(signer.includes(needle), 'missing per-route limit: ' + needle);
  assert.ok(signer.includes("app.get('/health', { config: { rateLimit: false } }"), '/health stays unlimited');
  const helper = signer.slice(signer.indexOf('function envRateMax'), signer.indexOf('await app.register(rateLimit'));
  assert.match(helper, /return \{ config: \{ rateLimit: \{ max: envRateMax\(maxEnv, defaultMax\), timeWindow: RATE_WINDOW \} \} \};/);
  // Raised ceilings: every limit is well above the old 30/min global bucket.
  let seen = 0;
  for (const m of signer.matchAll(/rateLimitFor\('SIGNER_RATE_LIMIT_[A-Z_]+_MAX', (\d+)\)/g)) {
    seen++;
    assert.ok(Number(m[1]) >= 60, 'limit for ' + m[1] + ' raised');
  }
  assert.equal(seen, 5, 'all five routes have per-route limits');
});

// ---------- (6) per-source-address sender serialization ----------

test('signer serializes sign+broadcast per source address through senderQueue', () => {
  assert.match(signer, /import \{ senderQueue, senderKey \} from '\.\/senderQueue\.js';/);
  assert.match(signer, /const txHash = await senderQueue\.run\(senderKey\(body\.network, keys\.address\), \(\) => signAndBroadcast\(\{/);
  // The queue wraps the sign+broadcast after auth/claim consumption (so a
  // waiting send never holds an authorization token longer than needed).
  const route = signer.slice(signer.indexOf("app.post('/v1/sign-and-broadcast'"));
  assert.ok(route.indexOf('senderQueue.run') < route.indexOf('onSigned: async'));

  assert.match(senderQueueSrc, /export class KeyedSerialQueue/);
  assert.match(senderQueueSrc, /async run<T>\(key: string, fn: \(\) => Promise<T>\): Promise<T>/);
  assert.match(senderQueueSrc, /this\.tails\.set\(key, tail\)/);
  assert.match(senderQueueSrc, /await prev\.catch\(\(\) => undefined\)/);
  assert.match(senderQueueSrc, /finally \{[\s\S]*?release\(\);[\s\S]*?if \(this\.tails\.get\(key\) === tail\) this\.tails\.delete\(key\);/);
  assert.match(senderQueueSrc, /export function senderKey\(network: string, sourceAddress: string\): string \{\s*return network \+ ':' \+ sourceAddress;/);
});

test('sender queue mirror: same key is strictly serial, different keys run in parallel, failures release', async () => {
  // Mirror of KeyedSerialQueue's algorithm (source is TS, not importable here).
  class KeyedSerialQueue {
    tails = new Map();
    async run(key, fn) {
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release; const gate = new Promise((r) => { release = r; });
      const tail = prev.then(() => gate);
      this.tails.set(key, tail);
      await prev.catch(() => undefined);
      try { return await fn(); } finally { release(); if (this.tails.get(key) === tail) this.tails.delete(key); }
    }
  }
  const q = new KeyedSerialQueue();
  let inFlight = 0; let maxSame = 0; const order = [];
  const task = (key, id, ms, fail = false) => q.run(key, async () => {
    inFlight++; maxSame = Math.max(maxSame, inFlight);
    order.push('start-' + id);
    await new Promise((r) => setTimeout(r, ms));
    order.push('end-' + id);
    inFlight--;
    if (fail) throw new Error('send failed ' + id);
    return id;
  });
  const results = await Promise.allSettled([
    task('ETHEREUM:0xabc', 'a1', 15), task('ETHEREUM:0xabc', 'a2', 5), task('ETHEREUM:0xabc', 'a3', 5, true),
    task('ETHEREUM:0xabc', 'a4', 5),
  ]);
  assert.equal(maxSame, 1, 'same source address never has two sends in flight');
  assert.deepEqual(order, ['start-a1', 'end-a1', 'start-a2', 'end-a2', 'start-a3', 'end-a3', 'start-a4', 'end-a4']);
  assert.equal(results[2].status, 'rejected', 'failed send propagates its error');
  assert.equal(results[3].status, 'fulfilled', 'a failed send releases the key for the next one');
  assert.equal(q.tails.size, 0, 'idle keys are cleaned up');

  // Different addresses are not blocked by each other.
  let active = 0; let peak = 0;
  const par = (key) => q.run(key, async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active--; });
  await Promise.all([par('ETHEREUM:0xaaa'), par('ETHEREUM:0xbbb'), par('BITCOIN:bc1qaaa')]);
  assert.equal(peak, 3, 'different source addresses broadcast in parallel');
});

// ---------- (5) submit vs confirm lanes + per-chain queues ----------

test('BackgroundJob carries lane + network; migration backfills and indexes', () => {
  const model = schema.slice(schema.indexOf('model BackgroundJob'), schema.indexOf('}', schema.indexOf('model BackgroundJob')) + 1);
  assert.match(model, /lane\s+String\s+@default\("submit"\)/);
  assert.match(model, /network\s+Network\?/);
  assert.match(model, /@@index\(\[lane, network, status, nextAttemptAt\]\)/);
  const p = 'prisma/migrations/20270101030000_job_lane_chain/migration.sql';
  assert.ok(existsSync(p), 'migration exists');
  const sql = read(p);
  assert.match(sql, /ADD COLUMN "lane" TEXT NOT NULL DEFAULT 'submit'/);
  assert.match(sql, /ADD COLUMN "network" "Network"/);
  assert.match(sql, /SET "lane" = 'confirm'/);
  assert.match(sql, /'PROCESS_DEPOSIT', 'PROCESS_TOPUP', 'DEPOSIT_SCAN_TRANSFER'/);
  assert.match(sql, /"payload"->>'network'/);
  assert.match(sql, /CREATE INDEX "BackgroundJob_lane_network_status_nextAttemptAt_idx"/);
});

test('lane routing: confirmation work in confirm lane, sends in submit lane, per chain', () => {
  const laneFn = jobs.slice(jobs.indexOf('export function laneForType'), jobs.indexOf('/** Normalize a payload network'));
  for (const t of ['PROCESS_DEPOSIT', 'PROCESS_TOPUP', 'DEPOSIT_SCAN_TRANSFER']) {
    assert.ok(laneFn.includes("case '" + t + "':"), t + ' routed explicitly');
  }
  assert.match(laneFn, /return 'confirm';/);
  assert.match(laneFn, /default:\s*return 'submit';/);
  assert.match(jobs, /export const JOB_LANES: readonly JobLane\[\] = \['submit', 'confirm'\];/);
  assert.match(jobs, /export const CHAIN_QUEUE_KEYS = \['sepolia', 'ethereum', 'bsc', 'solana', 'solana-devnet', 'bitcoin', 'tron', 'xrp', 'monero'\] as const;/);
  assert.match(jobs, /export const QUEUES: readonly QueueName\[\] = JOB_LANES\.flatMap\(\(lane\) =>/);
  assert.match(jobs, /\(\['general', \.\.\.CHAIN_QUEUE_KEYS\] as const\)\.map\(\(chain\) => `\$\{lane\}-\$\{chain\}` as QueueName\)/);
  assert.match(jobs, /return `\$\{lane\}-\$\{key\}` as QueueName;/);
  assert.ok(jobs.includes("const key = n ? n.toLowerCase().replace(/_/g, '-') : 'general';"), 'chain key kept in sync');
  // parseQueueName round-trips a queue name into the claim filter.
  assert.match(jobs, /const m = \/\^\(submit\|confirm\)-\(\.\+\)\$\/\.exec\(q\);/);
  assert.match(jobs, /if \(chain === 'general'\) return \{ lane, network: null \};/);
  assert.ok(jobs.includes("normalizeJobNetwork(chain.replace(/-/g, '_'))"), 'dash queue key maps back to the network value');
});

test('enqueue persists lane/network and wakes the matching per-chain queue', () => {
  assert.match(jobs, /const lane = laneForType\(type\);/);
  assert.match(jobs, /const network = normalizeJobNetwork\(\(payload as \{ network\?: unknown \} \| null\)\?\.network\);/);
  assert.match(jobs, /prisma\.backgroundJob\.create\(\{ data: \{ type, payload: payload as never, dedupeKey, lane, network \} \}\)/);
  assert.match(jobs, /const q = queues\?\.get\(queueForType\(type, network\)\);/);
});

test('processOne/drain accept a (lane, chain) filter and the SQL claim applies it', () => {
  assert.match(jobs, /async processOne\(filter\?: \{ lane\?: JobLane; network\?: Network \| null \}\): Promise<boolean>/);
  assert.match(jobs, /if \(filter\?\.lane\) conds\.push\(Prisma\.sql`"lane" = \$\{filter\.lane\}`\);/);
  assert.match(jobs, /filter\.network === null\s*\? Prisma\.sql`"network" IS NULL`\s*: Prisma\.sql`"network" = CAST\(\$\{filter\.network\} AS "Network"\)`\);/);
  assert.match(jobs, /async drain\(max = 20, filter\?: \{ lane\?: JobLane; network\?: Network \| null \}\)/);
  assert.match(jobs, /while \(n < max && \(await this\.processOne\(filter\)\)\) n\+\+;/);
});

test('worker runs one BullMQ worker per (lane, chain) queue, each claiming only its own work', () => {
  assert.match(worker, /import \{ jobService, startBackgroundLoops, QUEUES, parseQueueName, closeBullQueues \} from '\.\/services\/job\.service\.js';/);
  assert.match(worker, /for \(const q of QUEUES\) \{\s*const filter = parseQueueName\(q\);\s*if \(!filter\) continue;/);
  assert.match(worker, /new Worker\(q, async \(\) => \{ await jobService\.drain\(20, filter\); \}, \{ connection, concurrency: env\.WORKER_CONCURRENCY \}\)/);
  assert.ok(!/jobService\.drain\(20\); \}, \{ connection/.test(worker), 'no unfiltered drain per queue');
});

test('DB poll safety net and watcher drain separate lanes instead of one mixed drain', () => {
  const loops = jobs.slice(jobs.indexOf('export function startBackgroundLoops'));
  assert.match(loops, /for \(const lane of JOB_LANES\) \{\s*setInterval\(\(\) => \{\s*jobService\.drain\(10, \{ lane \}\)\.catch\(\(\) => undefined\);/);
  assert.match(watcher, /jobService\.drain\(50, \{ lane: 'confirm' \}\)/);
  assert.ok(!/jobService\.drain\(\d+\)/.test(loops), 'no lane-less drain loop');
});

test('chain-aware enqueues: mixed advance and pool payouts ride their chain queue', () => {
  assert.match(escrow, /enqueue\('ADVANCE_MIXED_WITHDRAWAL', \{ withdrawalId: r\.withdrawal\.id, network: r\.withdrawal\.network \}, 'mixed-advance:' \+ r\.withdrawal\.id\)/);
  assert.match(pool, /await jm\.enqueue\('BROADCAST_POOL_PAYOUT', \{ payoutId: pid, network \}, 'pool-payout:' \+ pid\)/);
  // Dead payout requeue preserves the chain.
  assert.match(jobs, /enqueue\('BROADCAST_POOL_PAYOUT', \{ payoutId, requeues: requeues \+ 1, \.\.\.\(p\.network \? \{ network: p\.network \} : \{\}\) \}/);
});

test('queue names round-trip deterministically (mirror of queueNameFor/parseQueueName)', () => {
  const keys = ['sepolia', 'ethereum', 'bsc', 'solana', 'solana-devnet', 'bitcoin', 'tron', 'xrp', 'monero'];
  const queueNameFor = (lane, network) => lane + '-' + (network ? network.toLowerCase().replace(/_/g, '-') : 'general');
  const parseQueueName = (q) => {
    const m = /^(submit|confirm)-(.+)$/.exec(q);
    if (!m) return null;
    if (m[2] === 'general') return { lane: m[1], network: null };
    return keys.includes(m[2]) ? { lane: m[1], network: m[2].replace(/-/g, '_').toUpperCase() } : null;
  };
  for (const lane of ['submit', 'confirm']) {
    for (const k of keys) {
      const q = queueNameFor(lane, k.replace(/-/g, '_'));
      assert.equal(q, lane + '-' + k);
      assert.deepEqual(parseQueueName(q), { lane, network: k.replace(/-/g, '_').toUpperCase() });
    }
    assert.deepEqual(parseQueueName(lane + '-general'), { lane, network: null });
    assert.equal(queueNameFor(lane, null), lane + '-general');
  }
  assert.equal(parseQueueName('deposits'), null, 'old lane-less queue names are not valid');
});
