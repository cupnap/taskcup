import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';

const records = new Map();
const statuses = new Map();
createServer({
  key:readFileSync('/certs/server.key'), cert:readFileSync('/certs/server.pem'),
}, async (req,res) => {
  const id = req.url;
  if (req.method === 'GET') {
    res.setHeader('content-type','application/json');
    return res.end(JSON.stringify(records.get(id) ?? []));
  }
  if (req.method === 'PUT') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    statuses.set(id,JSON.parse(Buffer.concat(chunks).toString()));
    return res.writeHead(204).end();
  }
  if (req.method !== 'POST') return res.writeHead(405).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const received = records.get(id) ?? [];
  received.push({
    authorization:req.headers.authorization, encoding:req.headers['content-encoding'],
    ttl:req.headers.ttl, topic:req.headers.topic, body:Buffer.concat(chunks).toString('base64url'),
  });
  records.set(id,received);
  const {status,holdMs=0} = statuses.get(id) ?? {status:201};
  if (holdMs) await delay(holdMs);
  if (status === 503) res.setHeader('retry-after','1');
  res.writeHead(status).end();
}).listen(9443,'0.0.0.0');
