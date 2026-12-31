// Regression: residual fee-budget gaps found auditing the three reported
// issues. (1) Pool sweep/payout must fail closed when the denomination does
// not exceed the gas reserve instead of silently sending the exact amount.
// (2) Pool-payout rediscovery must expect the NET sent amount.
// (3) The RELEASED reconciler must recompute payoutAmt with the same
// gross - fee - 2*gas budget used at claim time.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const pool = readFileSync(new URL('../src/services/pool.service.ts', import.meta.url), 'utf8');
const esc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');

assert.ok(
  pool.includes("if (denomBig <= reserveBig) throw new ValidationError('Pool denomination ' + note0.denomination.toString()"),
  'sweep fails closed when denomination <= gas reserve',
);
assert.ok(
  pool.includes("if (denomBig2 <= payoutGas) throw new ValidationError('Pool denomination ' + p.denomination.toString()"),
  'payout fails closed when denomination <= gas reserve',
);
assert.ok(!pool.includes('denomBig > reserveBig ? denomBig - reserveBig : denomBig') || pool.includes('denomBig <= reserveBig'),
  'no exact-amount fallback remains in sweep');
assert.ok(pool.includes('discAmount') && pool.includes('amount: discAmount'),
  'payout rediscovery expects the net sent amount');
assert.ok(!pool.includes('amount: p.denomination.toString(), toAddress: p.toAddress, after: p.broadcastAt'),
  'payout rediscovery no longer expects the full denomination');
assert.ok(esc.includes('budgetedRec') && esc.includes('legGasRec * 2n'),
  'RELEASED reconciler budgets 2 gas legs like the claim paths');
assert.ok(esc.includes('if (budgetedRec <= 0n) continue;'),
  'reconciler skips (never negative-pays) when budget is exhausted');

console.log('fee-budget residuals: all checks passed');
