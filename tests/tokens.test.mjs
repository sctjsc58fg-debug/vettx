import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Mirrors src/utils/tokens.ts (pure functions only).
function hashToken(token) { return createHash('sha256').update(token).digest('hex'); }
function tokensMatch(a, b) {
  if (a.length !== b.length) return false;
  try { return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); } catch { return false; }
}
function parseDurationMs(value, fallbackMs) {
  const m = /^([0-9]+)([smhd])$/.exec(value.trim());
  if (!m) return fallbackMs;
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return Number(m[1]) * mult[m[2]];
}

test('hashToken is deterministic and hex', () => {
  const h1 = hashToken('abc');
  const h2 = hashToken('abc');
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.notEqual(h1, hashToken('abcd'));
});

test('tokensMatch: equal hashes match, different do not', () => {
  const a = hashToken(randomBytes(16).toString('hex'));
  assert.equal(tokensMatch(a, a), true);
  assert.equal(tokensMatch(a, hashToken('other')), false);
  assert.equal(tokensMatch(a, 'short'), false);
});

test('parseDurationMs parses compact durations', () => {
  assert.equal(parseDurationMs('15m', 0), 15 * 60000);
  assert.equal(parseDurationMs('7d', 0), 7 * 86400000);
  assert.equal(parseDurationMs('1h', 0), 3600000);
  assert.equal(parseDurationMs('30s', 0), 30000);
  assert.equal(parseDurationMs('bogus', 999), 999);
});