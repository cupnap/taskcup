import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { frameShell } from './web-policy/apps/web/frame-shell.js';
import { deniedDocument, isDocumentRequest } from './web-policy/apps/web/network-denial.js';

const dist = resolve('dist');
const assets = process.env.TASKCUP_ASSET_DIR ?? resolve(dist,'assets');
const admissionOrigin = new URL(process.env.TASKCUP_ADMISSION_ORIGIN ?? 'http://127.0.0.1:8081');
const origin = new URL(process.env.APP_ORIGIN ?? '');
if (origin.protocol !== 'https:' || process.env.APP_ORIGIN !== origin.origin)
  throw Error('APP_ORIGIN must be an HTTPS origin without a trailing slash');
const {cdnOrigin} = JSON.parse(await readFile(join(dist,'taskcup-build.json'),'utf8'));
const index = await readFile(join(dist,'index.html'));
const mimeTypes = new Map([
  ['.js','application/javascript'], ['.mjs','application/javascript'], ['.css','text/css'],
  ['.html','text/html; charset=utf-8'], ['.webmanifest','application/manifest+json'],
  ['.svg','image/svg+xml'], ['.ico','image/x-icon'], ['.png','image/png'],
  ['.jpg','image/jpeg'], ['.jpeg','image/jpeg'], ['.webp','image/webp'],
  ['.woff2','font/woff2'], ['.woff','font/woff'], ['.wasm','application/wasm'],
  ['.txt','text/plain; charset=utf-8'],
]);
const immutableAsset = /^\/assets\/(?:[A-Za-z0-9][\w.-]*\/)*[A-Za-z0-9][\w.-]*-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;
const publicFiles = new Set([
  '/frame-policy.js', '/project-archive-download/worker.js', '/manifest.webmanifest',
  '/service-worker.js', '/offline.html', '/offline.css', '/offline.js', '/pwa/192.png', '/pwa/512.png',
  '/LICENSE.txt', '/THIRD-PARTY-NOTICES.txt',
]);
const offlineChunk = /^\/pwa\/build\/[\w.-]+\.js$/;

async function publishAssets(source, destination) {
  if (source === destination) return;
  await mkdir(destination,{recursive:true});
  for (const entry of await readdir(source,{withFileTypes:true})) {
    const from = join(source,entry.name);
    const to = join(destination,entry.name);
    if (entry.isDirectory()) {
      await publishAssets(from,to);
      continue;
    }
    if (!entry.isFile()) throw Error('Unexpected asset type in release');
    const temporary = join(destination,'.publish-'+randomUUID());
    try {
      await copyFile(from,temporary);
      try {
        await link(temporary,to);
      } catch (error) {
        if (error.code !== 'EEXIST' || !(await readFile(from)).equals(await readFile(to))) throw error;
      }
    } finally {
      await rm(temporary,{force:true});
    }
  }
}
await publishAssets(join(dist,'assets'),assets);

const staticSources = ["'self'",cdnOrigin].filter(Boolean).join(' ');
const pageHeaders = {
  'Content-Security-Policy':[
    "default-src 'self'",'script-src '+staticSources,"style-src "+staticSources+" 'unsafe-inline'",
    "img-src 'self' data: blob: https:",'font-src '+staticSources,
    "connect-src 'self' "+origin.origin.replace(/^https:/,'wss:'), "worker-src 'self'", "object-src 'none'",
    "base-uri 'none'","frame-src 'self'","frame-ancestors 'self'","form-action 'self'",
  ].join('; '),
  'X-Frame-Options':'SAMEORIGIN',
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Strict-Transport-Security':'max-age=31536000',
};

function send(req,res,status,type,body='') {
  res.writeHead(status,{'Content-Type':type,'Content-Length':Buffer.byteLength(body)});
  res.end(req.method==='HEAD' ? undefined : body);
}

async function admit(req, statusResource) {
  const peer = req.headers['x-forwarded-for'];
  // Only the edge proxy calls this private listener. It overwrites this header at ingress.
  const address = typeof peer==='string' && isIP(peer) ? peer : req.socket.remoteAddress;
  const endpoint = statusResource ? '/api/status' : '/api/policies/admission';
  const result = await fetch(new URL(endpoint,admissionOrigin),{
    method:statusResource?'HEAD':'GET',headers:{'x-forwarded-for':address,'x-taskcup-network-probe':'1'},signal:AbortSignal.timeout(3500),
  });
  await result.body?.cancel();
  return result.status;
}

async function file(req,res,path,cache) {
  const item = await stat(path).catch(error=>{
    if (error.code!=='ENOENT' && error.code!=='ENOTDIR') throw error;
  });
  if (!item?.isFile()) { send(req,res,404,'text/plain','Not found'); return; }
  res.writeHead(200,{
    'Content-Length':item.size,'Content-Type':mimeTypes.get(extname(path)) ?? 'application/octet-stream',
    'Cache-Control':cache,
  });
  if (req.method==='HEAD') res.end();
  else await pipeline(createReadStream(path),res);
}

async function route(req,res) {
  if (req.url==='/healthz' && (req.method==='GET' || req.method==='HEAD')) { res.writeHead(204).end(); return; }
  for (const [header,value] of Object.entries(pageHeaders)) res.setHeader(header,value);
  res.setHeader('Cache-Control','no-store');
  if (!['GET','HEAD'].includes(req.method)) {
    res.setHeader('Allow','GET, HEAD');
    send(req,res,405,'text/plain','Method not allowed');
    return;
  }
  const path = req.url.split('?',1)[0];
  const asset = immutableAsset.test(path);
  const publicFile = publicFiles.has(path) || offlineChunk.test(path);
  const staticFile = asset || publicFile;
  const document = isDocumentRequest(req.headers);
  const admitted = await admit(req,/^\/status\/?$/i.test(path) || (staticFile && !document)).catch(()=>503);
  if (admitted<200 || admitted>=300) {
    if (admitted===403 && document) {
      res.setHeader('Vary','Accept, Accept-Language, Sec-Fetch-Dest');
      send(req,res,403,'text/html; charset=utf-8',deniedDocument(req.headers['accept-language']));
    } else {
      const error = admitted===403
        ? {code:'FORBIDDEN',message:'Network access denied'}
        : {code:'SERVICE_UNAVAILABLE',message:'Service unavailable'};
      send(req,res,admitted===403?403:503,'application/json',JSON.stringify({error}));
    }
    return;
  }
  const shell = frameShell(req.url);
  if (shell) {
    res.setHeader('Content-Security-Policy',shell.policy);
    send(req,res,200,'text/html; charset=utf-8',shell.body);
    return;
  }
  // Asset URLs are versioned and remain immutable across rolling replacements of the web pods.
  if (asset) {
    // A reverse proxy may cache the origin response only when it preserves network admission.
    await file(req,res,join(assets,path.slice('/assets/'.length)),'private, max-age=31536000, immutable');
    return;
  }
  if (publicFile) { await file(req,res,join(dist,path),'no-store'); return; }
  if (path.startsWith('/assets/')) { send(req,res,404,'text/plain','Not found'); return; }
  send(req,res,200,'text/html; charset=utf-8',index);
}

const server = createServer((req,res)=>{
  void route(req,res).catch(()=>{
    if (res.headersSent) { res.destroy(); return; }
    send(req,res,503,'application/json','{"error":{"code":"SERVICE_UNAVAILABLE","message":"Service unavailable"}}');
  });
});
server.listen(Number(process.env.PORT ?? 8080),'0.0.0.0');
for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>server.close());
