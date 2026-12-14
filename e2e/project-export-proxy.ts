import { createHash } from 'node:crypto';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const projectExportChromiumArgs = ['--unsafely-treat-insecure-origin-as-secure=http://web:5173'];
const primary = 'http://api:3000';
const replica = 'http://api-replica:3000';
const cutAfter = 256*1024;

type Mode = 'stream'|'buffer-small'|'buffer-and-cut'|'hold'|'restart';
type Attempt = {
  target:string; mode:Mode; status?:number; bytes:number; complete:boolean; disconnected:boolean;
  resume?:()=>void; digest?:string;
};

async function cutAfterBuffering(source:IncomingMessage,destination:ServerResponse,attempt:Attempt) {
  const prefix = Buffer.alloc(cutAfter);
  for await (const chunk of source as AsyncIterable<Buffer>) {
    if (attempt.bytes<prefix.length) chunk.copy(prefix,attempt.bytes,0,prefix.length-attempt.bytes);
    attempt.bytes += chunk.length;
  }
  attempt.complete = source.complete;
  if (destination.destroyed) return;
  destination.writeHead(source.statusCode!,source.headers);
  destination.write(prefix.subarray(0,attempt.bytes),()=>setTimeout(()=>destination.destroy(),100));
}

async function sendBufferedArchive(source:IncomingMessage,destination:ServerResponse,attempt:Attempt) {
  const chunks:Buffer[] = [];
  for await (const chunk of source as AsyncIterable<Buffer>) {
    attempt.bytes += chunk.length;
    if (attempt.bytes>64*1024) throw new Error('Expected a small project archive');
    chunks.push(chunk);
  }
  attempt.complete = source.complete;
  destination.writeHead(source.statusCode!,source.headers);
  const archive = Buffer.concat(chunks,attempt.bytes);
  attempt.digest = createHash('sha256').update(archive).digest('hex');
  destination.end(archive);
}

function streamArchive(source:IncomingMessage,destination:ServerResponse,attempt:Attempt) {
  destination.writeHead(source.statusCode!,source.headers);
  const digest = createHash('sha256');
  source.pipe(destination);
  source.on('data',(chunk:Buffer)=>{
    digest.update(chunk);
    attempt.bytes += chunk.length;
    if (!attempt.resume && attempt.bytes>=cutAfter && (attempt.mode==='hold' || attempt.mode==='restart')) {
      source.pause();
      attempt.resume = ()=>source.resume();
    }
  });
  source.once('end',()=>{
    attempt.complete = source.complete;
    attempt.digest = digest.digest('hex');
  });
}

export async function projectExportProxy(origin:string) {
  const attempts:Attempt[] = [];
  let mode:Mode = 'stream';
  const proxy = createServer((incoming,outgoing)=>{
    const url = new URL(incoming.url!,origin);
    if (url.origin!==origin) { outgoing.writeHead(403).end(); return; }
    const archive = /^\/api\/projects\/[^/]+\/site-export\/archive$/.test(url.pathname);
    const target = mode==='restart' || attempts.length%2===1 ? replica : primary;
    const attempt:Attempt|undefined = archive ? {target,mode,bytes:0,complete:false,disconnected:false} : undefined;
    if (attempt) attempts.push(attempt);
    const upstream = request(new URL(url.pathname+url.search,archive ? target : origin),{
      method:incoming.method,headers:incoming.headers,
    });
    const deadline = attempt && setTimeout(()=>{
      attempt.status = 504;
      outgoing.writeHead(504).end();
      upstream.destroy();
    },75_000);
    upstream.on('response',response=>{
      if (deadline) clearTimeout(deadline);
      response.once('aborted',()=>outgoing.destroy());
      if (!attempt) { outgoing.writeHead(response.statusCode!,response.headers); response.pipe(outgoing); return; }
      attempt.status = response.statusCode;
      if (attempt.mode==='buffer-and-cut') void cutAfterBuffering(response,outgoing,attempt).catch(()=>outgoing.destroy());
      else if (attempt.mode==='buffer-small') void sendBufferedArchive(response,outgoing,attempt).catch(()=>outgoing.destroy());
      else streamArchive(response,outgoing,attempt);
    });
    upstream.on('error',()=>outgoing.destroy());
    outgoing.on('close',()=>{
      if (deadline) clearTimeout(deadline);
      if (attempt && !outgoing.writableFinished) attempt.disconnected = true;
      upstream.destroy();
    });
    incoming.pipe(upstream);
  });
  proxy.on('upgrade',(_request,socket)=>socket.destroy());
  await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  return {
    server:'http://127.0.0.1:'+(proxy.address() as AddressInfo).port,attempts,
    mode(next:Mode) {mode = next;},
    close() {proxy.closeAllConnections(); return new Promise<void>(resolve=>proxy.close(()=>resolve()));},
  };
}
