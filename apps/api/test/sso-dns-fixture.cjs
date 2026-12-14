const {createSocket} = require('node:dgram');
const {createServer} = require('node:http');
const packet = require('dns-packet');

const records = new Map();
const observed = new Map();
const socket = createSocket('udp4');
socket.on('message',(message,peer)=>{
  const query = packet.decode(message);
  const question = query.questions[0];
  const entry = records.get(question.name);
  const reply = () => {
    const rcode = !entry ? 3 : entry.unavailable ? 2 : 0;
    const answers = entry && !rcode ? entry.records.map(parts=>({type:'TXT',name:question.name,ttl:0,data:parts})) : [];
    const response = packet.encode({type:'response',id:query.id,flags:packet.AUTHORITATIVE_ANSWER | rcode,
      questions:query.questions,answers});
    socket.send(response,peer.port,peer.address);
  };
  if (!entry?.hold) return reply();
  entry.pending.push(reply);
  observed.get(question.name)?.();
});
socket.bind(5353,'0.0.0.0');

createServer(async (req,res)=>{
  const name = req.url.slice(1);
  if (req.method==='PUT') {
    let body = '';
    for await (const chunk of req) body+=chunk;
    const old=records.get(name);
    records.set(name,{...JSON.parse(body),pending:[]});
    for (const reply of old?.pending ?? []) reply();
  } else if(req.method==='GET' && name) {
    if (!records.get(name)?.pending.length) await new Promise(resolve=>observed.set(name,resolve));
    observed.delete(name);
  } else if(req.method==='DELETE') {
    for (const reply of records.get(name)?.pending ?? []) reply();
    records.delete(name);
  }
  res.end('ok');
}).listen(8053,'0.0.0.0');
