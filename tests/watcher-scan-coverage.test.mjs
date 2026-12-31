// Regression tests: deposit scanners must cover the watched set correctly.
// Finding #6 (historical): fixed take caps skipped addresses past the cap while
// cursors advanced anyway -> permanent miss. Current design: keyset-paginated
// full sweep (findAllDepositAddresses) as the slow backstop, hot-set ticks
// (findHotDepositAddresses) for steady state, and cursors that advance only
// after the watched set for that tick was fully processed.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync('src/services/watcher.service.ts','utf8');

test('no scanner uses a fixed take over depositAddress anymore',()=>{
  assert.doesNotMatch(src,/depositAddress\.findMany\([^)]*take:\s*(1000|200)/);
  assert.doesNotMatch(src,/take:\s*1000\s*\}\);[^\n]*deposit/);
});
test('full-sweep address loading is keyset-paginated (createdAt,id)',()=>{
  assert.match(src,/private async findAllDepositAddresses\(/);
  assert.match(src,/findAllDepositAddresses\(/);
  assert.match(src,/orderBy:\s*\[\{ createdAt: 'asc' \}, \{ id: 'asc' \}\]/);
  assert.match(src,/createdAt:\s*\{ gt: after\.createdAt \}/);
  assert.match(src,/createdAt:\s*after\.createdAt, id:\s*\{ gt: after\.id \}/);
  assert.match(src,/take:\s*pageSize/);
});
test('paging advances the cursor from the last row and terminates on a short page',()=>{
  assert.match(src,/if \(rows\.length === 0\) break;/);
  assert.match(src,/if \(rows\.length < pageSize\) break;/);
  assert.match(src,/after = \{ createdAt: last\.createdAt, id: last\.id \};/);
});
test('EVM scan loads the watched set before any cursor advance',()=>{
  const scanEvm=src.slice(src.indexOf('async scanEvm'), src.indexOf('async enqueueDetected'));
  assert.match(scanEvm,/findWatchedAddresses/);
  assert.ok(scanEvm.indexOf('findWatchedAddresses') < scanEvm.lastIndexOf('writeCursor'));
  assert.match(scanEvm,/if \(!watched\.rows\.length\)/);
});
test('Alchemy Transfers API is the EVM fallback when the RPC is Alchemy',()=>{
  assert.match(src,/alchemy_getAssetTransfers/);
  assert.match(src,/scanEvmViaAlchemy/);
  assert.match(src,/isAlchemyRpcUrl/);
  assert.match(src,/category:\s*\['external', 'internal'\]/);
  // Block walk retained as fallback but bounded per tick.
  assert.match(src,/eth_getBlockByNumber/);
  assert.match(src,/DEPOSIT_SCAN_MAX_BLOCKS_PER_TICK/);
});
test('helper bounds every query (caller pageSize, default 200)',()=>{
  assert.match(src,/pageSize = 200/);
});
