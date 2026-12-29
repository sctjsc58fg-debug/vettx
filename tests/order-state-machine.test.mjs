import { test } from 'node:test';
import assert from 'node:assert/strict';

// Pure-logic mirror: order state machine (kept in sync with src/services/order.service.ts TRANSITIONS).
// We re-implement expectations here so tests run without a DB or built dist.
// Mirror of GENERIC_TRANSITIONS in src/services/order.service.ts.
// The generic endpoint is pre-escrow ONLY (accept/decline). Every money-moving
// transition (deposit lock, fiat-sent, release, complete, dispute) lives in
// EscrowService and posts ledger entries -- it must NOT appear here.
const TRANSITIONS = {
  INTEREST: { ACCEPTED: ['seller', 'staff'], CANCELLED: ['buyer', 'seller', 'staff'] },
  ACCEPTED: { CANCELLED: ['buyer', 'seller', 'staff'] },
  AWAITING_PAYMENT_DETAILS: {},
  AWAITING_DEPOSIT: {},
  CRYPTO_LOCKED: {},
  FIAT_SENT: {},
  RELEASED: {},
  DISPUTED: {},
  EXPIRED: {},
  COMPLETED: {},
  CANCELLED: {},
};

function canTransition(from, to, actorRole) {
  const allowed = TRANSITIONS[from]?.[to];
  if (!allowed) return false;
  return allowed.includes(actorRole);
}

test('order state machine: happy path INTEREST -> ACCEPTED (seller); completion is escrow-owned', () => {
  assert.equal(canTransition('INTEREST', 'ACCEPTED', 'seller'), true);
  assert.equal(canTransition('ACCEPTED', 'COMPLETED', 'seller'), false);
});

test('order state machine: buyer cannot accept or complete', () => {
  assert.equal(canTransition('INTEREST', 'ACCEPTED', 'buyer'), false);
  assert.equal(canTransition('ACCEPTED', 'COMPLETED', 'buyer'), false);
});

test('order state machine: no money-state transition is reachable generically', () => {
  for (const from of ['ACCEPTED', 'AWAITING_DEPOSIT', 'CRYPTO_LOCKED', 'FIAT_SENT', 'RELEASED', 'DISPUTED']) {
    for (const to of ['COMPLETED', 'CRYPTO_LOCKED', 'FIAT_SENT', 'RELEASED', 'CANCELLED', 'DISPUTED']) {
      if (from === to) continue;
      // ACCEPTED->CANCELLED is the one allowed pre-escrow decline.
      if (from === 'ACCEPTED' && to === 'CANCELLED') continue;
      assert.equal(canTransition(from, to, 'seller'), false, from + ' -> ' + to + ' must be escrow-owned');
      assert.equal(canTransition(from, to, 'staff'), false, from + ' -> ' + to + ' must be escrow-owned (staff too)');
    }
  }
});

test('order state machine: no skipping, no backwards, terminal states final', () => {
  assert.equal(canTransition('INTEREST', 'COMPLETED', 'seller'), false);
  assert.equal(canTransition('COMPLETED', 'CANCELLED', 'seller'), false);
  assert.equal(canTransition('CANCELLED', 'ACCEPTED', 'seller'), false);
  assert.equal(canTransition('ACCEPTED', 'INTEREST', 'seller'), false);
});

test('order state machine: either party may cancel an open order', () => {
  assert.equal(canTransition('INTEREST', 'CANCELLED', 'buyer'), true);
  assert.equal(canTransition('ACCEPTED', 'CANCELLED', 'seller'), true);
});