// Document text extraction service. It runs in its own container without a network
// interface, on a read-only root filesystem, with memory, CPU and process limits, and
// answers only on a unix socket shared with the API. Each document is parsed by a
// short-lived child process with its own heap limit and deadline.
import {chmodSync,existsSync,unlinkSync} from 'node:fs';
import {createServer} from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import {documentRunner} from './runner.mjs';

const socket = process.env.EXTRACT_SOCKET ?? '/run/taskcup-extract/extract.sock';
const maxInput = Number(process.env.EXTRACT_MAX_BYTES ?? 25_000_000);
const parallel = Number(process.env.EXTRACT_CONCURRENCY ?? 2);
const run = documentRunner({
  memoryMb:Number(process.env.EXTRACT_MEMORY_MB ?? 256),
  residentMb:Number(process.env.EXTRACT_RESIDENT_MB ?? 360),
  timeoutMs:Number(process.env.EXTRACT_TIMEOUT_MS ?? 10_000),
});
let running = 0;
const waiting = [];

function slot() {
  if (running<parallel) { running++; return Promise.resolve(); }
  return new Promise(resolve=>waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next(); else running--;
}

async function extract(input) {
  await slot();
  try {
    return await run(input);
  } finally {
    release();
  }
}

// Diagnostics for the isolation test only: report whether this container can reach a host.
async function probe(target) {
  try {
    await dns.lookup(target.host);
  } catch (error) {
    return {connected:false,error:error.code ?? 'lookup failed'};
  }
  return new Promise(resolve=>{
    const connection = net.connect({host:target.host,port:target.port,timeout:2000});
    connection.on('connect',()=>{ connection.destroy(); resolve({connected:true}); });
    connection.on('timeout',()=>{ connection.destroy(); resolve({connected:false,error:'timeout'}); });
    connection.on('error',error=>resolve({connected:false,error:error.code}));
  });
}

// A body over the limit is drained, not cut off: the caller then reads the refusal instead of a reset connection.
function body(req,limit) {
  return new Promise((resolve,reject)=>{
    if (Number(req.headers['content-length'])>limit) { req.resume(); req.on('end',()=>reject(new Error('too large'))); req.on('error',reject); return; }
    const chunks = [];
    let size = 0;
    req.on('data',chunk=>{ size += chunk.length; if (size<=limit) chunks.push(chunk); });
    req.on('end',()=>size>limit ? reject(new Error('too large')) : resolve(Buffer.concat(chunks)));
    req.on('error',reject);
  });
}

const server = createServer(async (req,res)=>{
  const reply = (status,value) => res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
  try {
    if (req.method==='GET' && req.url==='/health') return reply(200,{ok:true});
    if (req.method==='POST' && req.url==='/extract') return reply(200,await extract(await body(req,maxInput)));
    if (req.method==='POST' && req.url==='/probe-network' && process.env.EXTRACT_NETWORK_PROBE==='1')
      return reply(200,await probe(JSON.parse((await body(req,4096)).toString('utf8'))));
    reply(404,{error:'not found'});
  } catch {
    if (!res.headersSent) reply(413,{ok:false,reason:'tooLarge'});
  }
});

if (existsSync(socket)) unlinkSync(socket);
server.listen(socket,()=>{
  chmodSync(socket,0o666);
  const uid = Number(process.env.EXTRACT_UID ?? 0);
  const gid = Number(process.env.EXTRACT_GID ?? uid);
  // The socket is created with the privileges of the volume owner; parsing runs unprivileged.
  if (uid && process.getuid?.()===0) { process.setgid(gid); process.setuid(uid); }
});
for (const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>server.close(()=>process.exit(0)));
