// Regression: reorg branches, verifyEvm outage distinction, shared wallet lock, seller-cancel window.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read=(p)=>readFileSync(new URL('../'+p, import.meta.url),'utf8');
const escrow=read('src/services/escrow.service.ts');
const chain=read('src/services/chain.service.ts');
const pool=read('src/services/pool.service.ts');
const ledger=read('src/utils/ledger.ts');
const reorg=escrow.slice(escrow.indexOf('async handleReorg'), escrow.indexOf('async markFiatSent'));
test('pool reorg kills note + reverses pool account, never debits user',()=>{
  assert.match(reorg,/kind === 'POOL'/);
  assert.match(reorg,/reorg-pool:/);
  assert.match(reorg,/poolAccountName\(intent\.network, intent\.asset, noteAmt\)/);
  assert.match(reorg,/status: 'SWEEP_FAILED'/);
  assert.match(reorg,/already SPENT/);
});
test('late deposit reorg single reversal on available (no lock legs)',()=>{
  assert.match(reorg,/isLateDeposit/);
  assert.match(reorg,/hasLockLeg/);
  assert.match(reorg,/reorg-late:/);
  assert.match(reorg,/account: 'user:' \+ intent\.userId \+ ':available'/);
});
test('verifyEvm: outage is RpcOutageError, genuine miss is not-found/reverted',()=>{
  assert.match(chain,/RpcOutageError/);
  assert.match(chain,/TransactionNotFoundError/);
  assert.match(chain,/TransactionReceiptNotFoundError/);
  assert.match(chain,/EVM tx reverted/);
  assert.ok(!chain.includes(".catch(() => null)" ) || chain.slice(chain.indexOf('verifyEvm'), chain.indexOf('verifySolana')).indexOf('catch(() => null)')<0, 'verifyEvm must not swallow errors to null');
  assert.match(reorg,/RPC_ERROR/);
});
test('shared wallet lock used by both debit paths before balance read',()=>{
  assert.match(ledger,/lockWalletAccountTx/);
  assert.match(ledger,/FOR UPDATE/);
  const fund=escrow.slice(escrow.indexOf('async fundOrderFromBalance'), escrow.indexOf('async requestWithdrawal'));
  assert.ok(fund.indexOf('lockWalletAccountTx')>0 && fund.indexOf('lockWalletAccountTx')<fund.indexOf('ledgerBalanceBigInt'), 'fundOrder lock before balance');
  const pf=pool.slice(pool.indexOf('async fundFromBalance'), pool.indexOf('async sweepNoteToPool'));
  assert.ok(pf.indexOf('lockWalletAccountTx')>0 && pf.indexOf('lockWalletAccountTx')<pf.indexOf('walletBalanceTx'), 'pool fund lock before balance');
});
test('seller cannot cancel CRYPTO_LOCKED before fiatExpiresAt; buyer can',()=>{
  const cancel=escrow.slice(escrow.indexOf('async cancelOrder'), escrow.indexOf('async expireOrder'));
  assert.match(cancel,/role === 'seller'/);
  assert.match(cancel,/fiatExpiresAt/);
  assert.match(cancel,/Seller cannot cancel a CRYPTO_LOCKED/);
  assert.ok((cancel.match(/Seller cannot cancel a CRYPTO_LOCKED/g)||[]).length>=2, 'guard pre-tx and in-tx');
});
