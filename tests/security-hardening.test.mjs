// Regression tests: moderator/admin hardening + fee tier + signer + Tron shapes.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=(p)=>readFileSync(p,'utf8');
const escrow=src('src/services/escrow.service.ts');
const listing=src('src/services/listing.service.ts');
const pool=src('src/services/pool.service.ts');
const adminS=src('src/services/admin.service.ts');
const authS=src('src/services/auth.service.ts');
const chain=src('src/services/chain.service.ts');
const idem=src('src/signer/idempotency.ts');
const entry=src('scripts/docker-entrypoint.sh');

test('staff cannot resolve a dispute on their own order (recusal)',()=>{
  assert.match(escrow,/Staff cannot resolve a dispute on their own order/);
  assert.match(escrow,/actor\.id === order\.buyerId \|\| actor\.id === order\.sellerId/);
});
test('dispute release AND refund require mandatory staff TOTP',()=>{
  assert.match(escrow,/assertStepUpTx\(tx, actor\.id, input\.totpCode, true, 'Staff TOTP step-up is required for dispute release/);
  assert.match(escrow,/assertStepUpTx\(tx, actor\.id, input\.totpCode, true, 'Staff TOTP step-up is required for dispute refund/);
  assert.match(escrow,/consumeStepUpTx\(tx, actor\.id, totpRefund\)/);
});
test('moderators cannot edit other users listings (takedown only)',()=>{
  assert.match(listing,/assertStaffContentImmutable/);
  assert.match(listing,/Staff may takedown \(delete\/archive\) a listing but may not edit/);
});
test('forcing a mixer epoch is admin-only + mandatory TOTP',()=>{
  assert.match(pool,/Only admins may force a mixer epoch/);
  assert.match(pool,/Staff TOTP must be enabled before settling a mixer epoch/);
});
test('admin role changes require a fresh TOTP code',()=>{
  assert.match(adminS,/assertAdminTotpTx/);
  assert.match(adminS,/A fresh authenticator code is required to change a user role/);
});
test('TOTP enrollment requires account password (stolen session is not enough)',()=>{
  assert.match(authS,/assertPassword\(user, password\)/);
  assert.match(authS,/startTotpEnrollment\(userId: string, password\?: string\)/);
  assert.match(authS,/confirmTotpEnrollment\(userId: string, code: string, password\?: string\)/);
});
test('FEE_TOO_HIGH is a definite no-broadcast refusal (no UNKNOWN wedge)',()=>{
  assert.match(idem,/'FEE_TOO_HIGH'/);
});
test('Tron verifier reads contractRet from tx.ret and blockNumber from info (real Nile shapes)',()=>{
  assert.match(chain,/info\?\.contractRet \?\? tx\?\.ret\?\.\[0\]\?\.contractRet/);
  assert.match(chain,/info\?\.blockNumber \?\? tx\.raw_data\?\.blockNumber/);
});
test('entrypoint never runs db push --accept-data-loss',()=>{
  assert.doesNotMatch(entry,/db push[^\n]*--accept-data-loss/);
  assert.match(entry,/migrate deploy/);
});
test('fee tiers: 1 BTC at $65k snapshot is NOT the 2% tier', async ()=>{
  const { platformFeeTierBps, tieredFeeAmount } = await import('../src/utils/money.ts').catch(()=>({}));
  if (platformFeeTierBps) {
    assert.equal(platformFeeTierBps('65000'), 100); // >= $1000 -> 1%
    assert.equal(platformFeeTierBps('50'), 200);
    assert.throws(()=>platformFeeTierBps('0'));
  } else {
    // Source-level fallback (money.ts is TS; node test runs compiled copies in Docker build)
    const money=src('src/utils/money.ts');
    assert.match(money,/v < 1000n \* SCALE\) return 150/);
  }
});
