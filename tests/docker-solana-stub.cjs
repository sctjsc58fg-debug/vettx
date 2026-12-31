const http = require('http');
const fs = require('fs');
// Stub Solana JSON-RPC for the Dockerized live test.
// Fresh /health + scenario files under /stubdata (shared volume):
//   health.json      {"tx":{...},"slot":1000}
//   sigs.json        {"<address>":[{"signature":"...","confirmationStatus":"confirmed","err":null}]}
//   tx_<signature>.json  {"result":{...}}   (full getTransaction envelope)
// getSlot -> health.slot (or 1000). Unknown tx -> result:null.
function send(res,obj){const b=JSON.stringify(obj);res.writeHead(200,{'Content-Type':'application/json'});res.end(b);}
function readJson(p){try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch{return null;}}
const server=http.createServer((req,res)=>{
  let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    let m={};try{m=JSON.parse(body||'{}');}catch{}
    const id=m.id??1;
    if(m.method==='getSlot'){const h=readJson('/stubdata/health.json');return send(res,{jsonrpc:'2.0',id,result:h?.slot??1000});}
    if(m.method==='getTransaction'){
      const sig=String((m.params||[])[0]||'');
      const f=readJson('/stubdata/tx_'+sig+'.json');
      if(f) return send(res,{jsonrpc:'2.0',id,result:f});
      const h=readJson('/stubdata/health.json');
      if(h&&h.tx) return send(res,{jsonrpc:'2.0',id,result:h.tx});
      return send(res,{jsonrpc:'2.0',id,result:null});
    }
    if(m.method==='getSignaturesForAddress'){
      const addr=String((m.params||[])[0]||'');
      const s=readJson('/stubdata/sigs.json')||{};
      return send(res,{jsonrpc:'2.0',id,result:s[addr]||[]});
    }
    if(m.method==='getGenesisHash') return send(res,{jsonrpc:'2.0',id,result:process.env.SOLANA_STUB_GENESIS||'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'});
    if(m.method==='getBalance') return send(res,{jsonrpc:'2.0',id,result:{context:{slot:1},value:100000000000}});
    if(m.method==='getHealth') return send(res,{jsonrpc:'2.0',id,result:'ok'});
    return send(res,{jsonrpc:'2.0',id,result:null});
  });
});
server.listen(8899,'0.0.0.0',()=>console.log('solana stub rpc on 8899'));
