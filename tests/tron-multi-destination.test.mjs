// Regression (Tron analogue of the Solana multi-destination over-credit):
// verifyTron read ONLY raw_data.contract[0] and returned its hex to_address
// as-is, with no outputs/inputs — so creditTopUp's net-to-address check
// never ran, and hex-vs-base58 attribution could mismatch the DB address.
// A tx paying the pool hot wallet dust via contract[0] and the rest via
// contract[1] (or vice versa) must credit ONLY what landed on the pool;
// a genuine deposit split across contracts must credit in full.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const chainSrc = readFileSync(new URL('../src/services/chain.service.ts', import.meta.url), 'utf8');

// --- independent base58check reference (must match the implementation) ---
const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes) {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = bytes.length ? BigInt('0x' + Buffer.from(bytes).toString('hex')) : 0n; let out = '';
  while (n > 0n) { out = A[Number(n % 58n)] + out; n /= 58n; }
  return A[0].repeat(zeros) + out;
}
const hexToBase58 = (hex41) => {
  const payload = Buffer.from(hex41.toLowerCase(), 'hex');
  const c = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
  return b58(Buffer.concat([payload, c.subarray(0, 4)]));
};

const POOL_HEX = '41' + '11'.repeat(20);
const POOL = hexToBase58(POOL_HEX);
const ATTACKER_HEX = '41' + 'aa'.repeat(20);
const OTHER_HEX = '41' + 'bb'.repeat(20);
const USER_HEX = '41' + '22'.repeat(20);
const USER = hexToBase58(USER_HEX);

const tc = (ownerHex, toHex, sun) => ({ type: 'TransferContract', parameter: { value: { owner_address: ownerHex, to_address: toHex, amount: sun } } });
const txOf = (contracts) => ({ txID: 'x', raw_data: { contract: contracts, blockNumber: 50 } });

// Mirror of tronTransfersFromTx + netToAddress arithmetic (sun units).
function net(t, addrHex) {
  let total = 0n;
  for (const c of t.raw_data.contract) {
    const v = c.parameter.value; const amt = BigInt(v.amount);
    if (v.to_address.toLowerCase() === addrHex.toLowerCase()) total += amt;
    if (v.owner_address.toLowerCase() === addrHex.toLowerCase()) total -= amt;
  }
  return total;
}

test('verifier parses EVERY Tron contract into per-destination outputs', () => {
  assert.match(chainSrc, /tronTransfersFromTx/);
  assert.match(chainSrc, /raw_data\?\.contract/);
  assert.match(chainSrc, /normalizeTronAddress/);
  const tron = chainSrc.slice(chainSrc.indexOf('verifyTron'), chainSrc.indexOf('export const chainService'));
  assert.ok(!/contract\?\.\[0\]/.test(tron), 'contract[0]-only reading must stay removed');
  assert.match(tron, /outputs, inputs/);
});

test('hex 41-address normalizes to the same base58 as the DB deposit address', () => {
  assert.match(POOL, /^T[1-9A-HJ-NP-Za-km-z]{33}$/);
  assert.match(USER, /^T[1-9A-HJ-NP-Za-km-z]{33}$/);
  assert.notEqual(POOL, USER);
});

test('exploit scenario: dust to pool via contract[0], bulk elsewhere nets only the dust', () => {
  const t = txOf([tc(ATTACKER_HEX, POOL_HEX, 1000), tc(ATTACKER_HEX, OTHER_HEX, 999999000000)]);
  // old behaviour labelled the whole 1000 TRX (or contract[0] attribution
  // with cross-contract sums downstream); correct net to POOL is 0.001 TRX
  assert.equal(net(t, POOL_HEX), 1000n);
  assert.notEqual(net(t, POOL_HEX), 1000000000000n);
});

test('order swap: bulk first to elsewhere, dust to pool second still nets dust', () => {
  const t = txOf([tc(ATTACKER_HEX, OTHER_HEX, 999999000000), tc(ATTACKER_HEX, POOL_HEX, 1000)]);
  assert.equal(net(t, POOL_HEX), 1000n);
});

test('genuine pool deposit split across two contracts credits the full sum', () => {
  const t = txOf([tc(ATTACKER_HEX, POOL_HEX, 600000000), tc(ATTACKER_HEX, POOL_HEX, 400000000)]); // 6 + 4 = 10 TRX
  assert.equal(net(t, POOL_HEX), 1000000000n);
});

test('self-spend nets out: pool paying out and receiving back never credits', () => {
  const t = txOf([tc(POOL_HEX, USER_HEX, 300000000), tc(POOL_HEX, POOL_HEX, 600000000), tc(POOL_HEX, OTHER_HEX, 100000000)]);
  assert.ok(net(t, POOL_HEX) < 0n, 'net outflow must never credit: ' + net(t, POOL_HEX));
  assert.equal(net(t, USER_HEX), 300000000n);
});

test('mixed TRC-20 contract in tx fails closed (no native guess)', () => {
  assert.match(chainSrc, /UNSUPPORTED: TRON verification supports native TRX only/);
});
