const http = require('http');
const fs = require('fs');
// Stub Tron full-node HTTP API for the Dockerized live test.
// Scenario files under /stubdata (shared volume, written by the curl container):
//   tx_<txID>.json        {"result":{...}}   (gettransactionbyid envelope)
//   info_<txID>.json      {"result":{...}}   (gettransactioninfobyid envelope)
//   accounts.json         {"<base58addr>":{"data":[{...tx...}]}}  (watcher scan)
// getnowblock -> {"block_header":{"raw_data":{"number":9000}}}
function send(res,obj){const b=JSON.stringify(obj);res.writeHead(200,{'Content-Type':'application/json'});res.end(b);}
function readJson(p){try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch{return null;}}
let stubN=Math.floor(Math.random()*1000000);
const server=http.createServer((req,res)=>{
  let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    const url=req.url||'';
    const txMatch=url.match(/\/v1\/accounts\/([^/]+)\/transactions/);
    if(txMatch){
      const addr=decodeURIComponent(txMatch[1]);
      const accts=readJson('/stubdata/accounts.json')||{};
      return send(res,{data:(accts[addr]||[]),meta:{page_size:20}});
    }
    let m={};try{m=JSON.parse(body||'{}');}catch{}
    console.log('tron-stub', req.method, url, JSON.stringify(m).slice(0,300));
    if(url.includes('/wallet/createtransaction')){
      // Signer sweep path. Scenario file /stubdata/createtransaction.json is
      // returned verbatim (e.g. {"Error":"insufficient balance"} for a
      // DEFINITE no-broadcast failure, or a tx object with raw_data_hex).
      // txID/raw_data_hex are minted fresh per call: a release does two sends
      // (payout + fee) and the recorded txHash must differ per leg, or the
      // signerBroadcast unique(txHash) constraint collides the second leg.
      const f=readJson('/stubdata/createtransaction.json');
      if(!f) return send(res,{Error:'insufficient balance'});
      if(f.Error) return send(res,f);
      stubN++;
      const fresh=String(stubN).padStart(6,'0')+'abcdef0123456789'.repeat(4);
      return send(res,{...f, txID: fresh.slice(0,64), raw_data_hex: fresh+'deadbeef'});
    }
    if(url.includes('/wallet/broadcasttransaction')){
      const f=readJson('/stubdata/broadcasttransaction.json');
      // Echo the signed tx's own txID: the signer records bc.txid as outHash,
      // and the shared scenario file's single fixed txid collides on the
      // unique(txHash) index between the payout and fee legs.
      const base = f||{result:true};
      return send(res, m.txID ? {...base, txid: String(m.txID)} : base);
    }
    if(!m.method){ const seg=String(url).split('?')[0].split('/').filter(Boolean).pop()||''; if(seg) m.method=seg; }
    const id=m.id??1;
    if(m.method==='gettransactionbyid'){
      const txid=String((m.params||[])[0]||m.value||'');
      const f=readJson('/stubdata/tx_'+txid+'.json');
      return send(res,{jsonrpc:'2.0',id,result:f?f.result:null});
    }
    if(m.method==='gettransactioninfobyid'){
      const txid=String((m.params||[])[0]||m.value||'');
      const f=readJson('/stubdata/info_'+txid+'.json');
      return send(res,{jsonrpc:'2.0',id,result:f?f.result:null});
    }
    if(m.method==='getnowblock') return send(res,{jsonrpc:'2.0',id,result:{block_header:{raw_data:{number:9000}}}});
    if(m.method==='getblockbylatestnum') return send(res,{jsonrpc:'2.0',id,result:{block_header:{raw_data:{number:9000}},transactions:[]}});
    if(m.method==='getaccount') return send(res,{jsonrpc:'2.0',id,result:{address:String((m.params||[])[0]||''),balance:100000000000}});
    return send(res,{jsonrpc:'2.0',id,result:null});
  });
});
server.listen(8090,'0.0.0.0',()=>console.log('tron stub http on 8090'));
