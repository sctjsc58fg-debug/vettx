// Live signer check against a local JSON-RPC stub (no network):
// evmNativeSend must query eth_getTransactionCount(from, 'pending') and sign
// the tx with that nonce (not 0). Run with tsx in the dev image.
import http from 'node:http';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { Network } from '@prisma/client';
import { evmNativeSend } from '../src/signer/chains.js';

const PORT = 18545;
const ZERO32 = '0x' + '0'.repeat(64);
const bloom = '0x' + '0'.repeat(512);
const recipient = '0x000000000000000000000000000000000000dEaD';
const privateKey = ('0x' + '11'.repeat(32)) as Hex;
const calls: Array<{ method: string; params: any[] }> = [];
let sentNonce: number | undefined;
let sentHash: string | undefined;
let sentTo: string | undefined;

function handle(call: any) {
  const { id, method, params = [] } = call;
  calls.push({ method, params });
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'eth_chainId': return ok('0xaa36a7'); // sepolia
    case 'eth_estimateGas': return ok('0x5208');
    case 'eth_gasPrice': return ok('0x3b9aca00');
    case 'eth_maxPriorityFeePerGas': return ok('0x3b9aca00');
    case 'eth_feeHistory': return ok({ oldestBlock: '0x1', baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'], gasUsedRatio: [0.5], reward: [['0x3b9aca00']] });
    case 'eth_blockNumber': return ok('0x20');
    case 'eth_getBlockByNumber': return ok({
      number: '0x10', hash: '0x' + 'ab'.repeat(32), parentHash: ZERO32, nonce: '0x0000000000000000',
      sha3Uncles: ZERO32, logsBloom: bloom, transactionsRoot: ZERO32, stateRoot: ZERO32, receiptsRoot: ZERO32,
      miner: recipient, difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x1',
      gasLimit: '0x1c9c380', gasUsed: '0x0', timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16),
      transactions: [], uncles: [], baseFeePerGas: '0x3b9aca00',
    });
    case 'eth_getTransactionCount': return ok('0x1'); // pending nonce = 1
    case 'eth_sendRawTransaction': {
      const raw = String(params[0]) as Hex;
      const tx = parseTransaction(raw);
      sentNonce = Number(tx.nonce);
      sentTo = tx.to;
      sentHash = keccak256(raw);
      return ok(sentHash);
    }
    case 'eth_getTransactionReceipt': return ok({
      transactionHash: sentHash ?? ('0x' + 'cd'.repeat(32)), transactionIndex: '0x0', blockHash: '0x' + 'ab'.repeat(32),
      blockNumber: '0x10', from: '0x0000000000000000000000000000000000000001', to: sentTo ?? recipient,
      cumulativeGasUsed: '0x5208', gasUsed: '0x5208', contractAddress: null, logs: [], logsBloom: bloom,
      status: '0x1', effectiveGasPrice: '0x3b9aca00', type: '0x2',
    });
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported method ' + method } };
  }
}

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const out = Array.isArray(body) ? body.map(handle) : handle(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) console.log('PASS: ' + name);
  else { failed++; console.log('FAIL: ' + name + (detail ? ' :: ' + detail : '')); }
}

server.listen(PORT, '127.0.0.1', async () => {
  try {
    let signedCbHash: string | undefined;
    const hash = await evmNativeSend({
      network: Network.SEPOLIA, privateKey, to: recipient, amount: '0.001',
      onSigned: (h) => { signedCbHash = h; },
    });
    const nonceCalls = calls.filter((c) => c.method === 'eth_getTransactionCount');
    check('nonce lookup used the pending block tag', nonceCalls.length >= 1 && nonceCalls[0]!.params[1] === 'pending', JSON.stringify(nonceCalls));
    check('signed transaction carries the pending nonce (1), not 0', sentNonce === 1, 'nonce=' + String(sentNonce));
    check('onSigned hash equals the broadcast hash', signedCbHash === hash && hash === sentHash, String(signedCbHash) + ' vs ' + String(hash));
    check('recipient matches the requested address', sentTo?.toLowerCase() === recipient.toLowerCase(), String(sentTo));
    check('nonce lookup happens before broadcast', calls.findIndex((c) => c.method === 'eth_getTransactionCount') < calls.findIndex((c) => c.method === 'eth_sendRawTransaction'));
  } catch (e: any) {
    failed++;
    console.log('ERROR: ' + (e?.stack || e?.message || String(e)));
  } finally {
    server.close();
  }
  console.log(failed ? 'EVM NONCE LIVE CHECK FAILED' : 'ALL EVM NONCE LIVE CHECKS PASSED');
  process.exit(failed ? 1 : 0);
});
