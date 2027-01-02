// Lot 6 drift regressions:
//  - API definite no-broadcast codes include FEE_TOO_HIGH (signer keeps its own list);
//  - ban checks use isActivelyBanned, so expired temporary bans do not block;
//  - velocity restore restores BOTH raw and USD tallies through restoreVelocity().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const escrow = read('src/services/escrow.service.ts');
const pool = read('src/services/pool.service.ts');
const discovery = read('src/services/discovery.ts');
const wallet = read('src/services/wallet.service.ts');
const idem = read('src/signer/idempotency.ts');
const shared = read('src/utils/definiteNoBroadcast.ts');
const caps = read('src/utils/withdrawalCaps.ts');
const listing = read('src/routes/listing.routes.ts');

test('API no-broadcast classification shares one list that includes FEE_TOO_HIGH', () => {
  for (const code of ['FEE_TOO_HIGH', 'INVALID_ADDRESS', 'APPROVAL_EXPIRED', 'AUTHORIZATION_PAYLOAD_MISMATCH']) {
    assert.ok(shared.includes("'" + code + "'"), 'shared API list includes ' + code);
  }
  assert.ok(wallet.includes('return isDefiniteNoBroadcastError(err);'));
  assert.ok(discovery.includes('return isDefiniteNoBroadcastError(err);'));
  // Signer list stays independent and still includes FEE_TOO_HIGH.
  assert.ok(idem.includes("'FEE_TOO_HIGH'"));
  assert.ok(!idem.includes('../utils/definiteNoBroadcast'));
});

test('withdrawal and optional-auth ban checks use isActivelyBanned', () => {
  assert.ok(escrow.includes("import { isActivelyBanned } from '../middleware/auth.js';"));
  assert.ok(pool.includes("import { isActivelyBanned } from '../middleware/auth.js';"));
  assert.ok(listing.includes('isActivelyBanned(user)'));
  for (const [name, src] of [['escrow', escrow], ['pool', pool]]) {
    assert.ok(src.includes('if (isActivelyBanned(userRow))'), name + ' withdrawal uses isActivelyBanned');
    assert.ok(!/isBanned \|\| \([^)]*bannedUntil && [^)]*bannedUntil > new Date\(\)\)/.test(src), name + ' manual ban check removed');
  }
  assert.ok(!/user\.isBanned && \(!user\.bannedUntil \|\| user\.bannedUntil > new Date\(\)\)/.test(listing));
});

test('restoreVelocity restores raw and USD tallies and is used by every reversal', () => {
  const helperStart = caps.indexOf('export async function restoreVelocity(');
  assert.ok(helperStart >= 0, 'restoreVelocity exists');
  const helper = caps.slice(helperStart);
  assert.ok(helper.includes('dailyWithdrawn: new Prisma.Decimal'));
  assert.ok(helper.includes('usdValueScaled(asset, amount)'));
  assert.ok(helper.includes('data.dailyWithdrawnUsd = new Prisma.Decimal'));
  // escrow.failWithdrawalWithReversal restores both tallies via the helper
  const failBody = escrow.slice(escrow.indexOf('async failWithdrawalWithReversal('), escrow.indexOf('async broadcastWithdrawal('));
  assert.ok(failBody.includes('await restoreVelocity(tx, acct, w.asset, w.amount.toString());'));
  assert.ok(!failBody.includes('dailyWithdrawn'));
  // pool reversal paths use the helper, not ad-hoc tally updates
  assert.ok(pool.includes('await restoreVelocity(tx, acct, w.asset, w.amount.toString());'));
  assert.ok(pool.includes('await restoreVelocity(tx, acct, cur.asset, cur.denomination.toString());'));
  assert.ok(!pool.includes('restoredRaw'));
  assert.ok(!pool.includes('restoredUsd'));
});
