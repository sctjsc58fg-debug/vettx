import { test } from 'node:test';
import assert from 'node:assert/strict';

// Mirrors src/utils/pagination.ts buildPaginatedResponse / getPagination.
function getPagination(page, limit) { return { skip: (page - 1) * limit, take: limit }; }
function buildPaginatedResponse(data, total, page, limit) {
  const totalPages = total === 0 ? 1 : Math.ceil(total / limit);
  return { data, meta: { total, page, limit, totalPages, hasNext: page < totalPages, hasPrev: page > 1 } };
}

test('getPagination computes skip/take', () => {
  assert.deepEqual(getPagination(1, 20), { skip: 0, take: 20 });
  assert.deepEqual(getPagination(3, 10), { skip: 20, take: 10 });
});

test('buildPaginatedResponse meta', () => {
  assert.equal(buildPaginatedResponse([], 0, 1, 20).meta.totalPages, 1);
  assert.equal(buildPaginatedResponse([], 0, 1, 20).meta.hasNext, false);
  const p2 = buildPaginatedResponse([], 50, 2, 20);
  assert.equal(p2.meta.totalPages, 3);
  assert.equal(p2.meta.hasNext, true);
  assert.equal(p2.meta.hasPrev, true);
  const last = buildPaginatedResponse([], 50, 3, 20);
  assert.equal(last.meta.hasNext, false);
});

// Mirrors src/services/admin.service.ts slugify.
function slugify(text) {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s-]/g, '').replace(/[\s_-]+/g, '-').replace(/^-+|-+$/g, '');
}

test('slugify produces validator-compatible slugs', () => {
  assert.equal(slugify('Bitcoin & Crypto!'), 'bitcoin-crypto');
  assert.equal(slugify('Café Münchën'), 'cafe-munchen');
  assert.equal(slugify('  HELLO   world  '), 'hello-world');
  assert.match(slugify('USDT / USDC'), /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
});