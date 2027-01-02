// Mixer fixes: distinct-user epoch minimum, privacy-mode helpers, XMR exemption.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {isPrivacyExempt, distinctUsers, privacyDelaySec, amountTierIndex} from '../src/utils/poolMath.mjs';

test('distinct-user helper counts each user once',()=>{
  assert.equal(distinctUsers(['alice','alice']),1);
  assert.equal(distinctUsers(['alice','bob']),2);
  assert.equal(distinctUsers([]),0);
  assert.equal(distinctUsers(['alice']),1);
});
test('Monero is privacy-exempt (already private by design); others are not',()=>{
  assert.equal(isPrivacyExempt('MONERO','XMR'),true);
  assert.equal(isPrivacyExempt('BITCOIN','BTC'),false);
  assert.equal(isPrivacyExempt('ETHEREUM','ETH'),false);
  assert.equal(isPrivacyExempt('TRON','TRX'),false);
});
test('privacy delay is random within [min,max] and honours bounds',()=>{
  assert.equal(privacyDelaySec(300,3600,0),300);
  assert.equal(privacyDelaySec(300,3600,0.999999),3600);
  const mid=privacyDelaySec(0,10,0.5); assert.ok(mid>=0&&mid<=10);
  assert.equal(privacyDelaySec(60,60,0.5),60);
  assert.equal(privacyDelaySec(3600,300,0),3600); // inverted range clamps to lo
});
test('amount tiers: different denominations never share a fresh-address tier',()=>{
  const denoms=['0.001','0.01','0.1','1'];
  assert.equal(amountTierIndex('0.001',denoms),0);
  assert.equal(amountTierIndex('0.01',denoms),1);
  assert.equal(amountTierIndex('0.1',denoms),2);
  assert.equal(amountTierIndex('1',denoms),3);
  assert.notEqual(amountTierIndex('0.001',denoms),amountTierIndex('1',denoms));
  // Top-up without denominations: magnitude tiers.
  assert.equal(amountTierIndex('0.5'),0);
  assert.ok(amountTierIndex('5')>amountTierIndex('0.5'));
  assert.ok(amountTierIndex('500')>amountTierIndex('5'));
});
