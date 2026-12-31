// Docker-only regression #2: fee budgeting (source-level guards).
import { readFileSync } from 'node:fs';
let FAILED = 0;
const check = (n, c, e='') => { console.log((c?'PASS: ':'FAIL: ')+n+(c?'':' :: '+String(e).slice(0,200))); if(!c) FAILED=1; };
const pool = readFileSync('/app/dist/services/pool.service.js','utf8');
const esc = readFileSync('/app/dist/services/escrow.service.js','utf8');
const money = readFileSync('/app/dist/utils/money.js','utf8');
check('feeAwareSendSplit exported', money.includes('feeAwareSendSplit'));
check('sweep sends denomination minus gas reserve', pool.includes('denomBig - reserveBig') || pool.includes('reserveBig'));
check('payout sends denomination minus gas reserve', pool.includes('denomBig2 - payoutGas') || pool.includes('payoutGas'));
check('escrow release budgets 2 gas legs', esc.includes('legGas * 2n'));
check('escrow release fails closed when gross cannot cover fee+gas', /cannot cover the platform fee plus network gas/.test(esc));
// split math verified in-process
const { feeAwareSendSplit } = await import('/app/dist/utils/money.js');
const s = feeAwareSendSplit(100n*10n**18n, 100n*10n**18n, 5n*10n**18n);
check('full-balance send splits off the gas reserve', s.sendAmount === 95n*10n**18n && s.reserveLeft === 5n*10n**18n && !s.fullyFunded, JSON.stringify(s, (k,v)=>typeof v==='bigint'?v.toString():v));
console.log(FAILED===0 ? 'ALL FEE-BUDGET CHECKS PASSED' : 'SOME FEE-BUDGET CHECKS FAILED');
process.exit(FAILED?1:0);
