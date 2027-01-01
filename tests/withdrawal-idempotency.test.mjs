// Mixed-withdrawal idempotency: a same-key replay must return the original
// withdrawal, not an error. The old check looked up a 'withdraw:<key>' ledger
// entry that the mixed path never writes, so replay fell through to the unique
// Withdrawal.idempotencyKey constraint (409) and invited fresh-key retries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const escrow = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');
const req = escrow.slice(escrow.indexOf('async requestWithdrawal('), escrow.indexOf('async handleScanTransfer('));

test('duplicate lookup uses Withdrawal.idempotencyKey, not a never-written ledger key', () => {
  assert.ok(!req.includes("findUnique({ where: { idempotencyKey: 'withdraw:' + input.idempotencyKey } })"), 'dead withdraw:<key> ledger lookup removed');
  assert.ok(req.includes('tx.withdrawal.findUnique({ where: { idempotencyKey: input.idempotencyKey } })'), 'looks up the canonical unique Withdrawal row');
  assert.ok(req.includes('if (existing.userId !== userId)'), 'cross-account key reuse still refused');
  assert.ok(req.includes("throw new ValidationError('idempotencyKey already used by another account')"), 'same message on cross-account reuse');
  assert.ok(req.includes('return { duplicate: true, withdrawal: existing };'), 'replay returns the original withdrawal marked duplicate');
});

test('duplicate check runs before TOTP verification, caps and any debit/create', () => {
  const dupIdx = req.indexOf('const existing = await tx.withdrawal.findUnique');
  const totpIdx = req.indexOf('await this.assertStepUpTx(tx, userId');
  const createIdx = req.indexOf('tx.withdrawal.create(');
  // The mixed path now debits via one batched ledger insert + aggregated
  // balance deltas instead of a per-part ledger() call.
  const debitIdx = req.indexOf('await tx.escrowLedgerEntry.createMany({ data: ledgerRows });');
  const balanceIdx = req.indexOf('await applyLedgerBalanceDeltasTx(tx, [');
  assert.ok(dupIdx > 0 && totpIdx > dupIdx && createIdx > totpIdx && debitIdx > createIdx, 'ordering: duplicate check -> TOTP -> create -> debit');
  assert.ok(balanceIdx > debitIdx, 'balance-table deltas apply with (after) the ledger batch');
});

test('mixed withdrawals still write their actual per-part ledger keys', () => {
  assert.ok(req.includes("idempotencyKey: 'pool-fund:mixed-withdrawal:' + w.id + ':' + i"));
  assert.ok(req.includes("idempotencyKey: 'pool-fund-credit:mixed-withdrawal:' + w.id + ':' + i"));
  assert.ok(req.includes("fundKey: 'mixed-withdrawal:' + input.idempotencyKey + ':' + i"));
});

test('concurrent same-key race returns the winner instead of a 409', () => {
  assert.ok(req.includes('}).catch(async (e: any) => {'), 'serializable retry has a unique-violation recovery branch');
  const catchIdx = req.indexOf('}).catch(async (e: any) => {');
  const catchBlock = req.slice(catchIdx, req.indexOf('}).then(async (r) => {', catchIdx));
  assert.ok(catchBlock.includes("if (e?.code === 'P2002')"), 'handles unique constraint violation');
  assert.ok(catchBlock.includes('prisma.withdrawal.findUnique({ where: { idempotencyKey: input.idempotencyKey } })'), 're-reads the winner after rollback');
  assert.ok(catchBlock.includes('return { duplicate: true, withdrawal: existing };'), 'returns winner as duplicate');
  assert.ok(catchBlock.includes('if (existing.userId !== userId)'), 'cross-account guard in race branch');
  assert.ok(catchBlock.includes('throw e;'), 'non-duplicate errors still propagate');
});

test('first request marks duplicate:false and later replay marks duplicate:true', () => {
  assert.ok(req.includes('return { duplicate: false, withdrawal: { ...w, mixed: true, mixingPoolNoteIds: noteIds } };'));
  assert.ok(req.includes('return { duplicate: true, withdrawal: existing };'));
});

test('behavioral idempotency suite + isolated-schema runner exist', () => {
  assert.ok(existsSync(new URL('./withdrawal-idempotency-inner.ts', import.meta.url)));
  const runner = readFileSync(new URL('./run-withdrawal-idempotency.sh', import.meta.url), 'utf8');
  assert.ok(runner.includes('withdrawal_idempotency_test'));
  assert.ok(runner.includes('DROP SCHEMA IF EXISTS withdrawal_idempotency_test CASCADE'));
  assert.ok(runner.includes('npx tsx tests/withdrawal-idempotency-inner.ts'));
});
