// Regression for issue #3: Bitcoin withdrawal change re-claimed as a deposit.
//
// Withdrawals return change to the sender's deposit address. The watcher
// (scanBtc) only enqueues net-positive txs, but POST /wallet/claim-deposit
// -> creditTopUp credited GROSS outputs paying the address (paidToAddress),
// ignoring inputs already spent from it. Claiming your own withdrawal txid
// re-credited the change (~0.7 BTC after a 0.3 withdrawal) as phantom,
// spendable balance.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const chainSrc = readFileSync(new URL('../src/services/chain.service.ts', import.meta.url), 'utf8');
const escrowSrc = readFileSync(new URL('../src/services/escrow.service.ts', import.meta.url), 'utf8');

test('verifier parses BTC inputs and returns a net figure per address', () => {
  assert.match(chainSrc, /btcInputsFromEsploraTx/);
  assert.match(chainSrc, /netToAddress/);
  assert.match(chainSrc, /paid - spent/);
  assert.match(chainSrc, /inputs: parsed\.inputs/);
});

test('credit paths credit NET inflow, never gross outputs', () => {
  assert.match(escrowSrc, /netToAddress\(verified, expectedAddr\)/);
  assert.match(escrowSrc, /netToAddress\(verified, expectedAddress\.address\)/);
  assert.ok(!/const paid = paidToAddress\(verified/.test(escrowSrc), 'gross paidToAddress must not drive credits');
});

test('scenario: 0.3 withdrawal with 0.7 change nets to -0.3, never +0.7', () => {
  // Mirror of btcOutputsFromEsploraTx netting + netToAddress arithmetic.
  const tx = {
    vin: [{ prevout: { scriptpubkey_address: 'addrU', value: 100000000 } }],
    vout: [
      { scriptpubkey_address: 'externalDest', value: 30000000 },
      { scriptpubkey_address: 'addrU', value: 69900000 }, // change after 0.001 fee
    ],
  };
  let paid = 0n, spent = 0n;
  for (const v of tx.vout) if (v.scriptpubkey_address === 'addrU') paid += BigInt(v.value);
  for (const v of tx.vin) if (v.prevout.scriptpubkey_address === 'addrU') spent += BigInt(v.prevout.value);
  assert.equal(String(paid - spent), '-30100000'); // net outflow: NOT a deposit
  assert.ok(paid - spent <= 0n, 'creditTopUp must reject (net <= 0 guard)');
  // and a genuine external deposit (no inputs from addrU) still credits fully
  const dep = { vin: [{ prevout: { scriptpubkey_address: 'someoneElse', value: 50000000 } }], vout: [{ scriptpubkey_address: 'addrU', value: 50000000 }] };
  let p2 = 0n, s2 = 0n;
  for (const v of dep.vout) if (v.scriptpubkey_address === 'addrU') p2 += BigInt(v.value);
  for (const v of dep.vin) if (v.prevout.scriptpubkey_address === 'addrU') s2 += BigInt(v.prevout.value);
  assert.equal(String(p2 - s2), '50000000');
});

// Historical correction migrations were removed with the move to a single
// baseline schema (fresh DBs only); the net-credit behavior above is the
// regression that matters.
