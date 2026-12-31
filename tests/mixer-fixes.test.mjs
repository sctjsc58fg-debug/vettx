// Mixer fixes: distinct-user epoch minimum, privacy-mode helpers, XMR exemption.
import {test} from 'node:test'; import assert from 'node:assert/strict';
import {isPrivacyExempt, distinctUsers, epochAnonymityReady, privacyDelaySec, amountTierIndex} from '../src/utils/poolMath.mjs';

test('epoch of 2 must be 2 DISTINCT users, not 2 parts from one user',()=>{
  assert.equal(distinctUsers(['alice','alice']),1);
  assert.equal(distinctUsers(['alice','bob']),2);
  assert.equal(epochAnonymityReady(['alice','alice'],2),false);
  assert.equal(epochAnonymityReady(['alice','bob','alice'],2),true);
  assert.equal(epochAnonymityReady([],2),false);
  assert.equal(epochAnonymityReady(['alice'],1),true);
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
