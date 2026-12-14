import {createHash,createHmac,hkdfSync,timingSafeEqual} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {readFile} from 'node:fs/promises';
import {RecordingStore,type Context,type Lifecycle,type Target} from './recording.ts';
import {canonicalRecording} from './recording-url.ts';

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const nonce=/^[a-zA-Z0-9_-]{43}$/;
const now=()=>Math.floor(Date.now()/1000);
const key=(secret:string,purpose:string)=>Buffer.from(hkdfSync('sha256',secret,'','taskcup/plugins/v1/'+purpose,32));
const hmac=(secret:Buffer,body:string)=>createHmac('sha256',secret).update(body).digest();
function equal(mac:Buffer,actual:Buffer) { return actual.length===mac.length && timingSafeEqual(actual,mac); }
function object(value:unknown):Record<string,unknown> {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : {};
}

class HttpError extends Error {
  readonly status:number;
  constructor(status:number) { super('Loom plugin request rejected');this.status=status; }
}

async function input(req:IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0]!=='application/json') throw new HttpError(415);
  let size=0;
  const data:Buffer[]=[];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size+=chunk.length;
    if (size>32768) throw new HttpError(413);
    data.push(chunk);
  }
  const raw=Buffer.concat(data).toString('utf8');
  try { return {raw,value:object(JSON.parse(raw))}; } catch { throw new HttpError(400); }
}

function identity(store:RecordingStore,authorization:string|undefined,operation:string) {
  const encoded=/^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(authorization??'')?.[1];
  if (!encoded || encoded.length>4096) throw new HttpError(401);
  const [head,body,signature]=encoded.split('.') as [string,string,string];
  let payload:Record<string,unknown>;
  try { payload=object(JSON.parse(Buffer.from(body,'base64url').toString('utf8'))); } catch { throw new HttpError(401); }
  const {installationId,sub,projectId,issueId,exp,iat,permissions}=payload;
  if (payload.iss!=='taskcup' || payload.aud!=='loom' || payload.kind!=='bridge' || payload.operation!==operation ||
    payload.slot!=='issue.panel' || typeof installationId!=='string' || !uuid.test(installationId) ||
    typeof sub!=='string' || !uuid.test(sub) || typeof issueId!=='string' || !uuid.test(issueId) ||
    typeof projectId!=='string' || !uuid.test(projectId) || typeof exp!=='number' || typeof iat!=='number' ||
    exp<=now() || iat>now()+2 || exp-iat>30 || !Array.isArray(permissions)) throw new HttpError(401);
  const secret=store.signingSecret(installationId);
  if (!secret || !equal(hmac(key(secret,'context'),head+'.'+body),Buffer.from(signature,'base64url'))) throw new HttpError(401);
  const context:Context={installationId,actorId:sub,projectId,issueId};
  return {context,permissions};
}

function allowed(permissions:unknown[],target:Target) {
  return permissions.includes(target==='description'?'issue.edit':'issue.comment');
}

function verifySignature(secret:string,raw:string,header:unknown) {
  if (typeof header!=='string') return false;
  const signature=/^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(header);
  return !!signature && Math.abs(now()-Number(signature[1]))<=300 &&
    equal(hmac(key(secret,'lifecycle'),signature[1]+'.'+raw),Buffer.from(signature[2]!,'hex'));
}

function json(res:ServerResponse,status:number,body:unknown) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(body));
}

type ServiceConfig={origin:string;appId:string;
  verifyInstall:(digest:string,proof:string)=>Promise<boolean>; asset:(name:string)=>Promise<string|Buffer>};
const files=new Map([['/panel','panel.html'],['/record','record.html'],['/preview','preview.html'],['/assets/panel.js','panel.js'],
  ['/assets/preview.js','preview.js'],['/assets/recorder.js','recorder.js'],['/assets/style.css','style.css']]);

export function createLoomService(store:RecordingStore,config:ServiceConfig) {
  const server=createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    void route(req,res).catch((error:unknown)=>{
      const status=error instanceof HttpError?error.status:503;
      json(res,status,{error:{code:status===503?'LOOM_UNAVAILABLE':'LOOM_REQUEST_REJECTED',message:'Loom plugin request rejected'}});
    });
  });
  async function route(req:IncomingMessage,res:ServerResponse) {
    const pathname=new URL(req.url??'/',config.origin).pathname;
    const filename=files.get(pathname);
    if (req.method==='GET' && filename) {
      const resource=await config.asset(filename);
      const record=pathname==='/record';
      if (filename.endsWith('.html')) {
        // Embedded shells run under Taskcup's opaque relay. Recording operations require signed bridge tickets.
        res.setHeader('Content-Security-Policy',[
          "default-src 'none'","base-uri 'none'","form-action 'none'","object-src 'none'",
          record?"frame-ancestors 'none'":'sandbox allow-scripts allow-forms allow-popups',"script-src 'self' "+config.origin,
          "style-src 'self' "+config.origin+(record?" 'unsafe-inline'":""),
          'frame-src https://www.loom.com','connect-src '+config.origin+(record?' https://www.loom.com':''),
          ...(record?["img-src 'self' data: https://www.loom.com"]:[]),
        ].join('; '));
      }
      if (filename.endsWith('.js')) res.setHeader('Access-Control-Allow-Origin','null');
      const contentType=filename.endsWith('.js')?'text/javascript':filename.endsWith('.css')?'text/css':'text/html';
      res.writeHead(200,{'Content-Type':contentType+'; charset=utf-8'}).end(resource);
      return;
    }
    if (pathname.startsWith('/bridge/') && req.headers.origin==='null') {
      res.setHeader('Access-Control-Allow-Origin','null');
      res.setHeader('Vary','Origin');
      if (req.method==='OPTIONS') {
        res.writeHead(204,{'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'authorization, content-type'}).end();
        return;
      }
    }
    if (req.method!=='POST') throw new HttpError(404);
    const {raw,value}=await input(req);
    if (pathname==='/bridge/record.start' || pathname==='/bridge/record.status') {
      const operation=pathname.slice('/bridge/'.length);
      const {context,permissions}=identity(store,req.headers.authorization,operation);
      if (operation==='record.start') {
        if (value.target!=='description' && value.target!=='comment') throw new HttpError(400);
        if (!allowed(permissions,value.target)) throw new HttpError(403);
        const record=store.start(context,value.target,now());
        return json(res,201,{launch:'/record#'+record.launch,poll:record.poll});
      }
      const record=typeof value.poll==='string' && nonce.test(value.poll) && store.status(context,value.poll,now());
      if (!record || !allowed(permissions,record.target)) throw new HttpError(404);
      return json(res,200,record);
    }
    if (pathname==='/record/session' || pathname==='/record/complete') {
      if (req.headers.origin!==config.origin) throw new HttpError(403);
      if (typeof value.token!=='string' || !nonce.test(value.token)) throw new HttpError(400);
      if (pathname==='/record/session') {
        const token=store.begin(value.token,now());
        if (!token) throw new HttpError(404);
        return json(res,200,{token,publicAppId:config.appId});
      }
      const url=canonicalRecording(value.url);
      if (!url) throw new HttpError(400);
      if (!store.complete(value.token,url,now())) throw new HttpError(404);
      return json(res,200,{saved:true});
    }
    const event=pathname.split('/').at(-1) as Lifecycle;
    if (pathname!=='/lifecycle/'+event || !['installed','enabled','disabled','updated','uninstalled'].includes(event))
      throw new HttpError(404);
    if (value.event!==event || value.key!=='loom' || typeof value.id!=='string' || !uuid.test(value.id) ||
        typeof value.installationId!=='string' || !uuid.test(value.installationId) || typeof value.baseUrl!=='string' ||
        !URL.canParse(value.baseUrl) || new URL(value.baseUrl).origin!==config.origin) throw new HttpError(400);
    const bodyDigest=createHash('sha256').update(raw).digest('hex');
    if (store.acknowledged(value.id,bodyDigest,now())) { res.writeHead(204).end(); return; }
    const secret=event==='installed' ? value.sharedSecret : store.signingSecret(value.installationId,false);
    if (typeof secret!=='string' || !nonce.test(secret) || !verifySignature(secret,raw,req.headers['x-taskcup-signature']))
      throw new HttpError(401);
    if (event==='installed') {
      const proof=req.headers['x-taskcup-install-proof'];
      if (typeof proof!=='string' || !/^\d{1,12}\.[a-f0-9]{64}$/.test(proof) ||
          !await config.verifyInstall(bodyDigest,proof)) throw new HttpError(401);
    }
    store.apply(event,value.id,value.installationId,bodyDigest,now(),secret);
    res.writeHead(204).end();
  }
  return server;
}

export function loomAsset(name:string) {
  return readFile(new URL((name.endsWith('.js')?'../dist/':'../web/')+name,import.meta.url));
}
