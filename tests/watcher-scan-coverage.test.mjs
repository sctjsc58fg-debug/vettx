// Regression tests: deposit scanners must cover EVERY active address each tick.
// Finding #6: EVM scanAll capped at take:1000 and SOL/BTC/XRP/TRX at take:200, so
// addresses past the cap were never scanned (EVM block cursor advances anyway ->
// permanent miss). Fix: keyset (createdAt,id) pagination via findAllDepositAddresses.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync('src/services/watcher.service.ts','utf8');

test('no scanner uses a fixed take over depositAddress anymore',()=>{
  assert.doesNotMatch(src,/depositAddress\.findMany\([^)]*take:\s*(1000|200)/);
  assert.doesNotMatch(src,/take:\s*1000\s*\}\);[^\n]*deposit/);
});
test('all five scanners load the complete address set via the paginated helper',()=>{
  const calls=src.match(/this\.findAllDepositAddresses\(/g)||[];
  assert.equal(calls.length,5); // EVM, SOL, BTC, XRP, TRON
  assert.match(src,/private async findAllDepositAddresses\(/);
});
test('pagination is keyset-ordered (createdAt,id) with a tie-breaker cursor predicate',()=>{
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
test('EVM block cursor only advances after the full set was loaded (no permanent miss)',()=>{
  const scanEvm=src.slice(src.indexOf('async scanEvm'), src.indexOf('async enqueueDetected'));
  assert.match(scanEvm,/findAllDepositAddresses/);
  assert.ok(scanEvm.indexOf('findAllDepositAddresses') < scanEvm.lastIndexOf('writeCursor'));
  assert.match(scanEvm,/await this\.writeCursor\(key, scannedTo \+ 1\)/);
  assert.match(scanEvm,/if \(!addrs\.length\) return 0;/);
});
test('helper bounds every query (caller pageSize, default 200)',()=>{
  assert.match(src,/pageSize = 200/);
  assert.match(src,/findAllDepositAddresses\(\{ network, asset, isActive: true \}, 1000\)/);
});

