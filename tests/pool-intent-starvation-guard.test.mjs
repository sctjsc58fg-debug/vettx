// Regression: pool deposits stopped being recognized once 100 open intents
// existed per network/asset. Opening pool intents is free and the matcher
// loaded only the OLDEST 100 open POOL intents; nothing ever moved POOL
// intents to EXPIRED, so they accumulated forever and held tag slots.
// Fix invariants:
//   - the pool matcher looks the intent up by its unique tagged exact amount
//     instead of windowing the oldest 100 open intents;
//   - the reconciler expires PENDING intents past expiresAt (EXPIRED);
//   - the tag-clash check and the per-user cap ignore expired intents;
//   - one account cannot hold more than MAX_OPEN_POOL_INTENTS_PER_USER
//     unexpired POOL intents per network/asset.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const esc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const jobs = readFileSync(new URL('../src/services/job.service.ts', import.meta.url), 'utf8');

test('pool matcher queries by the unique tagged exact amount, not the oldest 100', () => {
  const start = esc.indexOf("const openPool = await prisma.depositIntent.findMany(");
  assert.ok(start > 0, 'pool matcher query present');
  const end = esc.indexOf('});', start);
  const q = esc.slice(start, end);
  assert.ok(q.includes("kind: 'POOL'"), 'still scoped to POOL intents');
  assert.ok(q.includes('expectedAmount: new Prisma.Decimal(verified.receivedAmount)'), 'looks up by exact tagged amount');
  assert.ok(!q.includes('take: 100'), 'no 100-row open-intent window');
  assert.ok(q.includes('expiresAt: { gt: now }'), 'still ignores expired intents');
});

test('reconciler expires PENDING intents past expiresAt', () => {
  const start = esc.indexOf('async reconcileStuck()');
  assert.ok(start > 0);
  const body = esc.slice(start);
  assert.ok(body.includes('prisma.depositIntent.updateMany({'), 'expiry sweep present in reconcileStuck');
  const sweep = body.slice(body.indexOf('prisma.depositIntent.updateMany({'));
  const block = sweep.slice(0, sweep.indexOf('});') + 3);
  assert.ok(block.includes('status: DepositStatus.PENDING'), 'only PENDING intents expire (never CONFIRMING)');
  assert.ok(block.includes('expiresAt: { lt: new Date() }'), 'past-expiry filter');
  assert.ok(block.includes('status: DepositStatus.EXPIRED'), 'transitions to EXPIRED');
  assert.ok(body.includes('results.expiredIntents = expiredIntents.count;'), 'reported in reconcile results');
  assert.ok(jobs.includes('await this.escrow.reconcileStuck()'), 'called by the reconciler job');
});

test('tag clash check ignores expired intents so slots are released', () => {
  const start = pool.indexOf('const clash = await prisma.depositIntent.findFirst(');
  assert.ok(start > 0, 'clash query present');
  const block = pool.slice(start, pool.indexOf('});', start) + 3);
  assert.ok(block.includes('OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]'), 'expired intents do not hold slots');
  assert.ok(block.includes('expectedAmount: new Prisma.Decimal(candidate)'), 'still unique per tagged amount');
});

test('one account cannot hoard open pool intents for free', () => {
  assert.ok(pool.includes('export const MAX_OPEN_POOL_INTENTS_PER_USER = 10;'), 'cap constant defined');
  const start = pool.indexOf('async depositIntent(userId: string');
  assert.ok(start > 0);
  const body = pool.slice(start, pool.indexOf('async fundFromBalance', start));
  const capIdx = body.indexOf('prisma.depositIntent.count(');
  const createIdx = body.indexOf('prisma.depositIntent.create(');
  assert.ok(capIdx > 0 && createIdx > capIdx, 'cap is enforced before creating the intent');
  const capBlock = body.slice(capIdx, body.indexOf('});', capIdx) + 3);
  assert.ok(capBlock.includes("userId, network, asset, kind: 'POOL'"), 'count is scoped to the caller');
  assert.ok(capBlock.includes('OR: [{ expiresAt: null }, { expiresAt: { gt: openNow } }]'), 'expired intents do not count');
  assert.ok(body.includes('openMine >= MAX_OPEN_POOL_INTENTS_PER_USER'), 'fails closed at the cap');
});
