// Regression tests for the DB-side performance/reliability fixes:
//  (2) no global Prisma calls inside $transaction callbacks (they hold a
//      different connection / can deadlock or escape the transaction);
//  (4) a LedgerBalance table maintained in the SAME transaction as every
//      ledger write (O(1) reads; legacy SUM only as a pre-migration fallback);
//  (3) mixed withdrawals capped near 50 parts (env) and written in batches
//      (one note INSERT, one ledger INSERT, aggregated balance deltas).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const read = (p) => readFileSync(p, 'utf8');
function walkTs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkTs(p, out);
    else if (p.endsWith('.ts')) out.push(p.replace(/\\/g, '/'));
  }
  return out;
}

const escrow = read('src/services/escrow.service.ts');
const pool = read('src/services/pool.service.ts');
const ledger = read('src/utils/ledger.ts');
const envSrc = read('src/config/env.ts');
const schema = read('prisma/schema.prisma');

// ---------- (2) transaction hygiene via real TS AST ----------

function txCallbacks(file) {
  const text = read(file);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const cbs = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && /\.\$transaction$/.test(node.expression.getText(sf))) {
      for (const arg of node.arguments) {
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) cbs.push(arg.body);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return cbs;
}

test('no global prisma.* call inside any $transaction callback (API/worker code)', () => {
  const violations = [];
  let scanned = 0;
  for (const file of walkTs('src')) {
    if (file.startsWith('src/signer/')) continue; // signer has its own DB handle and no tx callbacks
    for (const body of txCallbacks(file)) {
      scanned++;
      const visit = (node) => {
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'prisma') {
          const { line } = body.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
          violations.push(file + ':' + (line + 1) + ' -> ' + node.getText().slice(0, 60));
        }
        // The old global helper fetched privacy settings on the global client
        // from inside transactions; in-tx callers must use ...With(tx, ...).
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'getPrivacySettings') {
          const { line } = body.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
          violations.push(file + ':' + (line + 1) + ' -> global getPrivacySettings() inside tx');
        }
        ts.forEachChild(node, visit);
      };
      visit(body);
    }
  }
  assert.ok(scanned > 5, 'AST scan found transaction callbacks (' + scanned + ')');
  assert.deepEqual(violations, [], 'global Prisma calls inside transactions: ' + violations.join('; '));
});

test('privacy settings have a client-bound variant used inside transactions', () => {
  assert.match(pool, /export async function getPrivacySettingsWith\(client: any, userId: any, network: any, asset: any\)/);
  const withFn = pool.slice(pool.indexOf('export async function getPrivacySettingsWith'), pool.indexOf('export async function getPrivacySettings('));
  assert.match(withFn, /client\.user\.findUnique\(/);
  assert.ok(!/\bprisma\./.test(withFn), 'With variant never touches the global client');
  const globalFn = pool.slice(pool.indexOf('export async function getPrivacySettings('), pool.indexOf('export async function setPrivacySettings('));
  assert.match(globalFn, /return getPrivacySettingsWith\(prisma, userId, network, asset\);/);
  // The in-transaction call sites use the tx-bound variant.
  const req = escrow.slice(escrow.indexOf('async requestWithdrawal('), escrow.indexOf('async handleScanTransfer('));
  assert.match(req, /getPrivacySettingsWith\(tx, userId, input\.network, input\.asset\)/);
  assert.match(pool, /getPrivacySettingsWith\(tx, userId, input\.network, input\.asset\)/); // withdraw
  assert.match(pool, /getPrivacySettingsWith\(tx, w\.userId, w\.network, w\.asset\)/); // advanceMixedWithdrawal
});

// ---------- (4) balance table ----------

test('LedgerBalance schema: unique (account, asset, network) with high-precision balance', () => {
  const model = schema.slice(schema.indexOf('model LedgerBalance'), schema.indexOf('}', schema.indexOf('model LedgerBalance')) + 1);
  assert.match(model, /account\s+String/);
  assert.match(model, /asset\s+AssetCode/);
  assert.match(model, /network\s+Network/);
  assert.match(model, /balance\s+Decimal\s+@db\.Decimal\(36, 18\)/);
  assert.match(model, /@@unique\(\[account, asset, network\]\)/);
});

test('LedgerBalance migration creates the table and backfills from the ledger', () => {
  const p = 'prisma/migrations/20270101020000_ledger_balance/migration.sql';
  assert.ok(existsSync(p), 'migration file exists');
  const sql = read(p);
  assert.match(sql, /CREATE TABLE "LedgerBalance"/);
  assert.match(sql, /CREATE UNIQUE INDEX "LedgerBalance_account_asset_network_key"/);
  assert.match(sql, /INSERT INTO "LedgerBalance"/);
  assert.match(sql, /FROM "EscrowLedgerEntry"/);
  // Backfill sign convention matches the account-side rule.
  assert.match(sql, /DEPOSIT_CREDIT/);
  assert.match(sql, /ESCROW_RELEASE/);
  assert.match(sql, /ESCROW_REFUND/);
  // Null-network ledger rows never contributed to network-scoped balances.
  assert.match(sql, /"network" IS NOT NULL/);
});

test('ledgerBalanceBigInt reads LedgerBalance by unique key; legacy SUM is only a fallback', () => {
  const fn = ledger.slice(ledger.indexOf('export async function ledgerBalanceBigInt'), ledger.indexOf('export async function applyLedgerBalanceDeltaTx'));
  assert.match(fn, /client\.ledgerBalance\.findUnique\(/);
  assert.match(fn, /account_asset_network: \{/);
  assert.match(fn, /if \(row\) return parseDecimalToBigInt\(row\.balance\.toString\(\)\)/);
  assert.ok(!/FROM "EscrowLedgerEntry"/.test(fn), 'no ledger SUM in the fast path');
  assert.match(fn, /return legacyLedgerSumBigInt\(client, where, target\)/);
  const legacy = ledger.slice(ledger.indexOf('async function legacyLedgerSumBigInt'), ledger.indexOf('export async function ledgerBalanceBigInt'));
  assert.match(legacy, /FROM "EscrowLedgerEntry"/);
});

test('applyLedgerBalanceDeltaTx updates atomically, seeding missing rows from legacy ledger rows', () => {
  const fn = ledger.slice(ledger.indexOf('export async function applyLedgerBalanceDeltaTx'), ledger.indexOf('export async function applyLedgerBalanceDeltasTx'));
  assert.match(fn, /if \(!network\) return null/);
  assert.match(fn, /UPDATE "LedgerBalance"/);
  assert.match(fn, /SET "balance" = "balance" \+ \(\$\{deltaStr\}\)::numeric/);
  assert.match(fn, /INSERT INTO "LedgerBalance"/);
  assert.match(fn, /ON CONFLICT \("account", "asset", "network"\) DO UPDATE/);
  // Regression: the seed SUM already includes this tx's just-inserted ledger
  // row(s); adding the delta again on the insert path double-counted every
  // first write (caught by the behavioral idempotency suite).
  assert.match(fn, /const seeded = parseDecimalToBigInt\(String\(legacy\[0\]\?\.bal \?\? '0'\)\);/);
  assert.ok(!/seeded \+ signedDeltaBig/.test(fn), 'seed value must not re-add the delta already in the ledger SUM');
  assert.match(fn, /SET "balance" = "LedgerBalance"\."balance" \+ \(\$\{deltaStr\}\)::numeric/);
  const signed = ledger.slice(ledger.indexOf('export function ledgerSignedDeltaBigInt'), ledger.indexOf('async function legacyLedgerSumBigInt'));
  assert.match(signed, /CREDIT_TYPE_NAMES\.has\(entryType\) \? amt : -amt/);
});

test('both ledger writers delegate to the shared same-transaction balance update', () => {
  const escLedger = escrow.slice(escrow.indexOf('async function ledger(tx: any, args: any)'), escrow.indexOf('async function ledger(tx: any, args: any)') + 300);
  assert.match(escLedger, /return writeLedgerEntryTx\(tx, args\);/);
  const poolLedger = pool.slice(pool.indexOf('async function ledgerTx(tx: any, a: any)'), pool.indexOf('async function ledgerTx(tx: any, a: any)') + 300);
  assert.match(poolLedger, /return writeLedgerEntryTx\(tx, a\);/);
  const shared = ledger.slice(ledger.indexOf('export async function writeLedgerEntryTx'), ledger.indexOf('export async function writeLedgerEntryTx') + 1200);
  assert.match(shared, /applyLedgerBalanceDeltaTx\(tx, \{[^}]*account: args\.account[^}]*ledgerSignedDeltaBigInt\(args\.type, args\.amount\)/s);
});

// ---------- (3) mixed-withdrawal cap + batching ----------

test('mixed-withdrawal part cap is env-configurable and defaults near 50', () => {
  assert.match(envSrc, /WITHDRAWAL_MAX_MIXED_PARTS: z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.max\(1000\)\.default\(50\)/);
  const req = escrow.slice(escrow.indexOf('async requestWithdrawal('), escrow.indexOf('async handleScanTransfer('));
  assert.match(req, /const maxMixedParts = env\.WITHDRAWAL_MAX_MIXED_PARTS;/);
  assert.match(req, /if \(breakdown\.parts\.length > maxMixedParts\)/);
  assert.ok(!req.includes('breakdown.parts.length > 1000'), 'old hardcoded 1000 cap removed');
  // The cap check precedes the remainder check and the DB work.
  assert.ok(req.indexOf('breakdown.parts.length > maxMixedParts') < req.indexOf('pool-fund:mixed-withdrawal:'), 'cap rejected before any write');
});

test('mixed-withdrawal notes and ledger rows are batch-inserted, not one round-trip per part', () => {
  const req = escrow.slice(escrow.indexOf('async requestWithdrawal('), escrow.indexOf('async handleScanTransfer('));
  assert.match(req, /mintPoolNotesBatchTx\(tx, breakdown\.parts\.map\(/);
  assert.match(req, /await tx\.escrowLedgerEntry\.createMany\(\{ data: ledgerRows \}\);/);
  assert.match(req, /await applyLedgerBalanceDeltasTx\(tx, \[/);
  assert.ok(!/mintPoolNoteTx\(tx/.test(req), 'no per-part note insert in requestWithdrawal');
  assert.ok(!/await ledger\(tx, /.test(req), 'no per-part ledger() insert in requestWithdrawal');
  // Balance deltas are aggregated: one user debit + one credit per pool account.
  assert.match(req, /const poolCredits = new Map<string, bigint>\(\);/);
  assert.match(req, /signedDeltaBig: -totalDebit/);

  const batch = pool.slice(pool.indexOf('export async function mintPoolNotesBatchTx'), pool.indexOf('export async function mintPoolNotesBatchTx') + 700);
  assert.match(batch, /const data = items\.map\(\(a\) => poolNoteCreateData\(a, randomUUID\(\)\)\);/);
  assert.match(batch, /await tx\.poolNote\.createMany\(\{ data \}\);/);
  assert.match(batch, /if \(!items\.length\) return \[\];/);
});

test('batched ledger rows keep explicit ids and the original per-part idempotency keys', () => {
  const req = escrow.slice(escrow.indexOf('async requestWithdrawal('), escrow.indexOf('async handleScanTransfer('));
  assert.match(req, /id: randomUUID\(\), userId, entryType: LedgerEntryType\.WITHDRAWAL/);
  assert.match(req, /idempotencyKey: 'pool-fund:mixed-withdrawal:' \+ w\.id \+ ':' \+ i/);
  assert.match(req, /idempotencyKey: 'pool-fund-credit:mixed-withdrawal:' \+ w\.id \+ ':' \+ i/);
  assert.match(req, /const firstEntryId = ledgerRows\[0\]\?\.id \?\? null;/);
});
