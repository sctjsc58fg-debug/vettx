const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
let transferSeq = 0;
// Stub monero-wallet-rpc for Docker dynamic tests.
//  get_address {address_index} -> deterministic fake subaddress per index
//  get_transfers -> scenario file /stubdata/xmr_transfers.json (verbatim result)
//  get_transfer_by_txid -> scenario file /stubdata/xmr_tx_<txid>.json result
//  transfer -> records body to /stubdata/xmr_transfer_last.json, returns tx_hash
function fakeAddr(index) { return '4' + String(index).padStart(94, '1'); }
function send(res, obj) { const b = JSON.stringify(obj); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(b); }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
    let m = {}; try { m = JSON.parse(body || '{}'); } catch {}
    const id = m.id ?? 1;
    console.log('xmr-stub', m.method, JSON.stringify(m.params || {}).slice(0, 220));
    if (m.method === 'get_address') {
      const idx = Number(m.params?.address_index ?? 0);
      return send(res, { jsonrpc: '2.0', id, result: { address: fakeAddr(idx), address_index: idx, account_index: 0 } });
    }
    if (m.method === 'get_transfers') {
      const f = readJson('/stubdata/xmr_transfers.json');
      return send(res, { jsonrpc: '2.0', id, result: f || { in: [], out: [], pool: [], pending: [] } });
    }
    if (m.method === 'get_transfer_by_txid') {
      const txid = String(m.params?.txid || '');
      const f = readJson('/stubdata/xmr_tx_' + txid + '.json');
      return send(res, { jsonrpc: '2.0', id, result: f || { transfers: [] } });
    }
    if (m.method === 'transfer') {
      try { fs.writeFileSync('/stubdata/xmr_transfer_last.json', JSON.stringify(m.params || {})); } catch {}
      const f = readJson('/stubdata/xmr_transfer_result.json');
      // Real monero-wallet-rpc returns a fresh txid per transfer. A constant
      // hash here collides in the signer's TX_HASH_ALREADY_RECORDED guard on
      // the second distinct send (prod idempotency working as designed), so
      // generate a unique 64-hex hash per call unless a scenario overrides.
      const uniqueHash = crypto.createHash('sha256').update('xmr-stub-transfer:' + (++transferSeq) + ':' + Date.now() + ':' + crypto.randomBytes(16).toString('hex') + ':' + JSON.stringify(m.params || {})).digest('hex');
      return send(res, { jsonrpc: '2.0', id, result: f || { tx_hash: uniqueHash, tx_key: 'stubkey' } });
    }
    if (m.method === 'get_balance' || m.method === 'get_accounts') {
      return send(res, { jsonrpc: '2.0', id, result: { balance: 0, unlocked_balance: 0, per_subaddress: [] } });
    }
    return send(res, { jsonrpc: '2.0', id, result: {} });
  });
});
server.listen(8091, '0.0.0.0', () => console.log('xmr stub http on 8091'));
