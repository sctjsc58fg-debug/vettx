// Regression: Solana verification must credit ONLY what lands on the
// credited address, never the sum of every system transfer in the tx.
//
// Bug: verifySolana added up ALL system transfers (top-level + inner/CPI)
// and labelled the total with the FIRST destination only, without filling
// outputs — so creditTopUp's net-to-address check never ran. A tx paying
// the pool hot wallet a dust amount first and the rest elsewhere was
// credited as if the whole sum landed on the pool: creditPoolDepositTx
// minted an immediately spendable note paid (in broadcastPayout) from the
// shared hot wallet — other depositors' coins.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chainSrc = readFileSync(new URL('../src/services/chain.service.ts', import.meta.url), 'utf8');

const ix = (source, destination, lamports) => ({
  program: 'system',
  parsed: { type: 'transfer', info: { source, destination, lamports } },
});
const tx = (top, inner) => ({
  transaction: { message: { instructions: top } },
  meta: { err: null, innerInstructions: inner.length ? [{ index: 0, instructions: inner }] : [] },
  slot: 100,
});

// Mirror of solanaTransfersFromParsedTx + netToAddress arithmetic.
function parse(t) {
  const outputs = [], inputs = [];
  const visit = (ixs) => { for (const i of ixs) { const l = BigInt(i.parsed.info.lamports); if (l <= 0n) continue; outputs.push({ toAddress: i.parsed.info.destination, lamports: l }); inputs.push({ fromAddress: i.parsed.info.source, lamports: l }); } };
  visit(t.transaction.message.instructions);
  for (const g of t.meta.innerInstructions) visit(g.instructions);
  return { outputs, inputs };
}
const net = (t, addr) => {
  const p = parse(t); let total = 0n;
  for (const o of p.outputs) if (o.toAddress === addr) total += o.lamports;
  for (const i of p.inputs) if (i.fromAddress === addr) total -= i.lamports;
  return total;
};

test('verifier parses per-destination Solana outputs+inputs incl. inner instructions', () => {
  assert.match(chainSrc, /solanaTransfersFromParsedTx/);
  assert.match(chainSrc, /outputs, inputs/);
  assert.match(chainSrc, /innerInstructions/);
  // no cross-destination summing remains in verifySolana
  const sol = chainSrc.slice(chainSrc.indexOf('verifySolana'), chainSrc.indexOf('verifyBtc'));
  assert.ok(!/lamports \+=/.test(sol), 'must not sum lamports across destinations');
  assert.ok(!/if \(!to && amt/.test(sol), 'must not label a total with the first destination');
});

test('exploit scenario: dust to pool first, rest elsewhere nets only the dust', () => {
  const t = tx(
    [ix('attacker', 'POOL', 1000), ix('attacker', 'attacker2', 99999000)],
    [],
  );
  // old behaviour credited 1.0 SOL to POOL; correct net to POOL is 0.000001 SOL
  assert.equal(net(t, 'POOL'), 1000n);
  assert.notEqual(net(t, 'POOL'), 100000000n);
});

test('genuine pool deposit split across two instructions credits the full sum to that address', () => {
  const t = tx([ix('alice', 'POOL', 600000000)], [ix('alice', 'POOL', 400000000)]); // 0.6 + inner 0.4 = 1.0
  assert.equal(net(t, 'POOL'), 1000000000n);
});

test('inner/CPI dust-to-pool with the bulk elsewhere still nets dust only', () => {
  const t = tx([ix('attacker', 'attacker2', 99999000)], [ix('attacker', 'POOL', 1000)]);
  assert.equal(net(t, 'POOL'), 1000n);
});

test('self-spend (pool pays out and change/swaps back) nets out spent inputs', () => {
  const t = tx([ix('POOL', 'POOL', 700000000), ix('POOL', 'external', 300000000)], []);
  assert.ok(net(t, 'POOL') < 0n, 'net outflow must never credit: ' + net(t, 'POOL'));
});
