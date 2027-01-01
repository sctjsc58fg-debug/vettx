// Docker-only regression: pool fee/value economics (source-level guards on
// the compiled dist inside the api image).
import { readFileSync } from 'node:fs';
let FAILED = 0;
const check = (n, c, e='') => { console.log((c?'PASS: ':'FAIL: ')+n+(c?'':' :: '+String(e).slice(0,200))); if(!c) FAILED=1; };
const pool = readFileSync('/app/dist/services/pool.service.js','utf8');
const esc = readFileSync('/app/dist/services/escrow.service.js','utf8');
const money = readFileSync('/app/dist/utils/money.js','utf8');
check('poolNetworkFeeFor exported', money.includes('poolNetworkFeeFor'));
check('default pool network fees present', money.includes('DEFAULT_POOL_NETWORK_FEES'));
check('sweep uses original user debit (denomination + fee)', pool.includes('poolFundDebitBigInt') && pool.includes('sweepBig'));
check('sweep no longer subtracts a gas reserve', !pool.includes('denomBig - reserveBig') && !pool.includes('gasReserveFor'));
check('payout sends the full denomination', pool.includes('payoutSendAmount') && !/bigintToDecimalString\(denom\s*-\s*(reserve|payoutGas)/.test(pool) && !pool.includes('gasReserveFor'));
check('direct deposit asks denomination + fee + tag', pool.includes('denomBig + feeBig + k * tagStep') || (pool.includes('feeBig') && pool.includes('k * tagStep')));
check('balance-funded entry debits denomination + fee', pool.includes('denomBig + feeBig') && pool.includes('totalBig'));
check('escrow release budgets 2 gas legs', esc.includes('legGas * 2n'));
check('escrow release fails closed when gross cannot cover fee+gas', /cannot cover the platform fee plus network gas/.test(esc));
// fee math verified in-process via the compiled helpers
const { poolNetworkFeeFor, defaultPoolNetworkFee, parseDecimalToBigInt } = await import('/app/dist/utils/money.js');
check('TRX built-in fee is 0.3', defaultPoolNetworkFee('TRX') === parseDecimalToBigInt('0.3'), String(defaultPoolNetworkFee('TRX')));
check('explicit override "0" disables fee', poolNetworkFeeFor('TRX', { POOL_NETWORK_FEE_TRX: '0' }) === 0n);
check('explicit override wins over default', poolNetworkFeeFor('TRX', { POOL_NETWORK_FEE_TRX: '0.25', POOL_NETWORK_FEE_DEFAULT: '9' }) === parseDecimalToBigInt('0.25'));
check('unset TRX falls back to built-in', poolNetworkFeeFor('TRX', {}) === parseDecimalToBigInt('0.3'));
console.log(FAILED===0 ? 'ALL FEE-BUDGET CHECKS PASSED' : 'SOME FEE-BUDGET CHECKS FAILED');
process.exit(FAILED?1:0);
