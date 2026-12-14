import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {resolve} from 'node:path';
import {OutboundClient} from '../../apps/api/src/core/outbound.ts';
import {Confluence, ConfluenceError, type CloudApp, type Connection, type Http, issueStorage, releaseStorage, taskcupIssueKey} from './provider.ts';
import {apiToken, candidateInstallation, digest, lifecycleSignature, matches, material, record, type Context, unsign, uuid} from './security.ts';
import {confluenceLocale, confluenceText} from './web/copy.ts';
import {Storage, type Job, type JobInput} from './store.ts';

const invalid = () => new ConfluenceError(400,'INVALID_INPUT');
const missing = () => new ConfluenceError(404,'NOT_FOUND');
const denied = () => new ConfluenceError(403,'FORBIDDEN');
const unconnected = () => new ConfluenceError(401,'CONFLUENCE_CONNECT');
const errorMessages: Record<string,string> = {
  INVALID_INPUT:'Check the submitted values.',
  NOT_FOUND:'Resource not found',
  FORBIDDEN:'Permission denied',
  CONFLUENCE_CONNECT:'Connect your Confluence account.',
  CONFLUENCE_FORBIDDEN:'Your Confluence account cannot complete this action.',
  CONFLUENCE_SITE_UNAVAILABLE:'This Confluence site is unavailable to your account.',
  CONFLUENCE_QUEUE_FULL:'Wait for an earlier publication to finish.',
  CONFLUENCE_CONFLICT:'A page with this title already exists.',
  CONFLUENCE_CONNECTION_CHANGED:'The connection changed. Reload and try again.',
  CONFLUENCE_REJECTED:'Confluence rejected this request.',
  JOB_ID_REUSED:'This publication identifier is already in use.',
};

function endpoint(input: string) {
  const url=new URL(input);
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid();
  return url;
}

const env=process.env;
const manifest=record(JSON.parse(await readFile(new URL('./taskcup/manifest.json',import.meta.url),'utf8')));
const publicOrigin=endpoint(env.CONFLUENCE_PUBLIC_ORIGIN??String(manifest.baseUrl)).origin;
const taskcupOrigin=endpoint(env.CONFLUENCE_TASKCUP_ORIGIN??'https://taskcup.example.test').origin;
const taskcupApi=endpoint(env.CONFLUENCE_TASKCUP_API||taskcupOrigin+'/api').href.replace(/\/+$/,'');
if (!env.DATABASE_URL) throw Error('Configure DATABASE_URL for the dedicated Confluence database');
const dataCenter=env.CONFLUENCE_DC_URL ? endpoint(env.CONFLUENCE_DC_URL).href : undefined;
const outbound=new OutboundClient();
const transport:Http=async (url,options)=>{
  const result=await outbound.request(url.href,{...options,signal:AbortSignal.timeout(8000)});
  let body:unknown=null;
  if (result.status>=200 && result.status<300) {
    try { body=JSON.parse(result.body.toString('utf8')); } catch { /* response schemas reject malformed provider data */ }
  }
  return {body,status:result.status,link:Array.isArray(result.headers.link)?result.headers.link.join(','):result.headers.link};
};
const testProvider=env.NODE_ENV==='test' && env.CONFLUENCE_TEST_PROVIDER_ORIGIN
  ? endpoint(env.CONFLUENCE_TEST_PROVIDER_ORIGIN) : undefined;
const confluence=new Confluence(transport,testProvider && {authorize:testProvider,api:testProvider});
const store=new Storage();
await store.start();
const cloudClientId=env.CONFLUENCE_CLIENT_ID;
const clientSecret=cloudClientId?await store.cloudAppSecret(cloudClientId,env.CONFLUENCE_CLIENT_SECRET):null;
const cloud=env.CONFLUENCE_CLOUD_SITE && cloudClientId && clientSecret ? {
  site:endpoint(env.CONFLUENCE_CLOUD_SITE).origin,clientId:cloudClientId,clientSecret,callback:publicOrigin+'/oauth/callback',
} satisfies CloudApp : undefined;

const refreshes=new Map<string,Promise<Connection>>();
async function credential(owner:{installationId:string;sub:string}, expected?:string):Promise<Connection> {
  const stored=await store.credential(owner);
  if (!stored || (expected && stored.revision!==expected)) throw unconnected();
  if (stored.edition==='data-center' && dataCenter) return {edition:'data-center',site:dataCenter,accessToken:stored.value.accessToken};
  if (stored.edition!=='cloud' || !cloud) throw unconnected();
  if (stored.value.expiresAt>Date.now()+60_000) return {edition:'cloud',site:cloud.site,...stored.value};
  const ownerKey=owner.installationId+'/'+owner.sub+'/'+stored.revision;
  const app=cloud;
  let pending=refreshes.get(ownerKey);
  if (!pending) {
    pending=(async ()=>{
      const lease=randomUUID();
      if (!await store.refresh(owner,stored.revision,lease)) throw new ConfluenceError(503,'CONFLUENCE_BUSY');
      const result=await confluence.refresh(app,stored.value);
      if (!await store.refresh(owner,stored.revision,lease,result)) throw unconnected();
      return {edition:'cloud',site:app.site,cloudId:result.cloudId,accessToken:result.accessToken} satisfies Connection;
    })().finally(()=>refreshes.delete(ownerKey));
    refreshes.set(ownerKey,pending);
  }
  return pending;
}

async function taskcup(path:string, token:string) {
  const response=await transport(new URL(taskcupApi+path),{method:'GET',headers:{Authorization:'Bearer '+token}});
  if ([401,403,404].includes(response.status)) throw missing();
  if (response.status!==200) throw new ConfluenceError(503,'TASKCUP_UNAVAILABLE');
  return record(response.body);
}

async function issue(target:{issueId?:string|null;projectId:string}, key:unknown, token:string) {
  if (!target.issueId) throw missing();
  if (!taskcupIssueKey(key)) throw invalid();
  const item=await taskcup('/issues/'+key,token);
  if (item.id!==target.issueId || item.projectId!==target.projectId || !taskcupIssueKey(item.key)) throw missing();
  return {key:item.key,description:typeof item.description==='string'?item.description:''};
}

function string(value:unknown, min:number, limit:number) {
  if (typeof value!=='string' || value.length<min || value.length>limit || /[\0\p{Cs}]/u.test(value)) throw invalid();
  return value;
}
const cursor = (body:Record<string,unknown>) => body.cursor===undefined?undefined:string(body.cursor,1,2070);
function expectedRevision(body:Record<string,unknown>) {
  if (body.expectedRevision===null || matches(body.expectedRevision,uuid)) return body.expectedRevision;
  throw invalid();
}

function titleAndSpace(body:Record<string,unknown>) {
  const title=string(body.title,1,255).trim();
  const space=string(body.space,1,255);
  if (!title || !/^[a-zA-Z0-9_~.-]+$/.test(space)) throw invalid();
  return {title,space};
}

async function operation(op:string, ctx:Context, body:Record<string,unknown>, installToken:string) {
  switch (op) {
    case 'connection.status': {
      const stored=await store.credential(ctx);
      const canPublish=ctx.permissions.includes(ctx.issueId?'issue.edit':'releases.manage');
      return {edition:stored?.edition??null,revision:stored?.revision??null,cloud:!!cloud,dataCenter:!!dataCenter,canPublish};
    }
    case 'connection.pat': {
      if (!dataCenter || !matches(body.token,/^[!-~]{8,8192}$/)) throw invalid();
      await store.change(ctx,expectedRevision(body),{edition:'data-center',value:{accessToken:body.token}});
      return {edition:'data-center'};
    }
    case 'connection.oauth': {
      if (!cloud) throw missing();
      return {path:'/oauth/start?ticket='+await store.begin(ctx,expectedRevision(body))};
    }
    case 'connection.disconnect':
      await store.change(ctx,expectedRevision(body));
      return {};
    case 'spaces.list':
      return confluence.spaces(await credential(ctx),cursor(body));
    case 'pages.mentions': {
      const item=await issue(ctx,body.issueKey,installToken);
      return confluence.mentions(await credential(ctx),item.key,cursor(body));
    }
    case 'pages.read': {
      if (!ctx.issueId) throw missing();
      const page=await confluence.page(await credential(ctx),string(body.pageId,1,2048).trim());
      // The trailing publication marker is used only to recover an interrupted provider response.
      return {...page,storage:page.storage.replace(
        /<p>Taskcup operation: [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}<\/p>\s*$/iu,'')};
    }
    case 'pages.create': {
      if (!ctx.issueId) throw missing();
      if (!ctx.permissions.includes('issue.edit')) throw denied();
      if (!matches(body.id,uuid) || !taskcupIssueKey(body.issueKey) ||
        (body.template!=='brief' && body.template!=='decision')) throw invalid();
      return store.enqueue(ctx,body.id,{...titleAndSpace(body),issueKey:body.issueKey,template:body.template,locale:confluenceLocale(body.locale) ?? 'en'});
    }
    case 'release.publish':
      if ((ctx.slot!=='project.tab' && ctx.slot!=='project.pages') || !ctx.permissions.includes('releases.manage')) throw denied();
      if (!matches(body.id,uuid) || !matches(body.versionId,uuid)) throw invalid();
      return store.enqueue(ctx,body.id,{...titleAndSpace(body),releaseNotes:string(body.notes,1,130_000)},body.versionId);
    case 'jobs.status':
      if (!matches(body.id,uuid)) throw invalid();
      return store.status(ctx,body.id);
    default:
      throw missing();
  }
}

function header(req:IncomingMessage,name:string) {
  const value=req.headers[name];
  return typeof value==='string'?value:'';
}

async function rawBody(req:IncomingMessage,max=160_000) {
  const chunks:Buffer[]=[];
  let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>max) throw new ConfluenceError(413,'INVALID_INPUT');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks,size);
}

function data(raw:Buffer) {
  let value:unknown;
  try {value=JSON.parse(raw.toString('utf8'));} catch {throw invalid();}
  if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid();
  return record(value);
}

async function lifecycle(req:IncomingMessage, path:string) {
  const raw=await rawBody(req,32_000);
  const message=data(raw);
  const {id,installationId,key,event,baseUrl,sharedSecret,apiToken:issued}=message;
  const origin=typeof baseUrl==='string' && URL.canParse(baseUrl)?endpoint(baseUrl):null;
  if (!matches(id,uuid) || !matches(installationId,uuid) || !matches(event,/^(installed|updated|enabled|disabled|uninstalled)$/)
      || path!=='/lifecycle/'+event || key!=='confluence' || origin?.origin!==publicOrigin || origin.pathname!=='/') throw invalid();
  const previous=await store.getInstall(installationId);
  const callbackDigest=digest(raw);
  if (!previous && event==='uninstalled' && await store.removed(installationId,callbackDigest)) return;
  const secret=previous?.secret??(event==='installed' && matches(sharedSecret,material)?sharedSecret:null);
  if (!secret || !lifecycleSignature(raw,header(req,'x-taskcup-signature'),secret)) throw denied();
  if (!previous) {
    const proof=header(req,'x-taskcup-install-proof');
    if (!/^\d{1,12}\.[a-f0-9]{64}$/.test(proof)) throw denied();
    const result=await outbound.request(taskcupApi+'/plugins/verify-install',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({proof,digest:callbackDigest}),
    });
    if (result.status!==204) throw denied();
  }
  if ((event==='installed' || event==='updated') && !matches(issued,apiToken)) throw invalid();
  await store.lifecycle(id,installationId,event,secret,matches(issued,apiToken)?issued:undefined,callbackDigest);
}

const sessionsCookie='confluence_oauth_browser';
function browserCookie(token:string,max:number) {
  return sessionsCookie+'='+token+'; Path=/oauth/callback; HttpOnly; SameSite=Lax; Max-Age='+max+
    (publicOrigin.startsWith('https:')?'; Secure':'');
}

async function oauth(req:IncomingMessage,res:ServerResponse,url:URL) {
  if (!cloud) throw missing();
  if (url.pathname==='/oauth/start') {
    const ticket=url.searchParams.get('ticket');
    if (!matches(ticket,material)) throw invalid();
    const attempt=await store.authorize(ticket);
    if (!attempt) throw missing();
    res.writeHead(303,{'Location':confluence.authorize(cloud,attempt.state).href,
      'Set-Cookie':browserCookie(attempt.browser,600)}).end();
    return;
  }
  const code=url.searchParams.get('code'), state=url.searchParams.get('state');
  const browser=header(req,'cookie').split(';').map(cookie=>cookie.trim()).find(cookie=>cookie.startsWith(sessionsCookie+'='))?.slice(sessionsCookie.length+1);
  if (!matches(code,/^[!-~]{1,4096}$/) || !matches(state,material) || !matches(browser,material)) throw invalid();
  const owner=await store.exchange(state,browser);
  if (!owner) throw missing();
  const secret=await confluence.exchange(cloud,code);
  if (!await store.finishOAuth(owner,state,secret)) throw missing();
  const language = (req.headers['accept-language'] ?? '').split(',')
    .map(tag => confluenceLocale(tag.split(';')[0]?.trim())).find(Boolean) ?? 'en';
  res.writeHead(200,{'Set-Cookie':browserCookie('',0),'Content-Type':'text/plain; charset=utf-8','Content-Language':language})
    .end(confluenceText(language, 'authorized'));
}

const assets:Record<string,[string,string]>={'/issue.html':['panel.html','text/html'],'/release.html':['panel.html','text/html'],
  '/panel.js':['panel.js','text/javascript'],'/copy.js':['copy.js','text/javascript'],'/panel.css':['panel.css','text/css']};
const server=createServer({maxHeaderSize:12_000},async (req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',`default-src 'none'; img-src 'none'; script-src ${publicOrigin}; style-src ${publicOrigin}; connect-src ${publicOrigin}; base-uri 'none'; form-action 'none'`);
  try {
    const url=new URL(req.url??'/',publicOrigin);
    const path=url.pathname;
    if (req.method==='GET' && path==='/health') {res.writeHead(204).end();return;}
    if (req.method==='GET' && path==='/manifest.json') {
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({...manifest,baseUrl:publicOrigin}));return;
    }
    const asset=assets[path];
    if (req.method==='GET' && asset) {
      const file=asset[1]==='text/javascript'&&env.CONFLUENCE_WEB_ROOT
        ? resolve(env.CONFLUENCE_WEB_ROOT,asset[0])
        : new URL('./web/'+asset[0],import.meta.url);
      const bytes=await readFile(file);
      // The public module script is loaded by a frame with an opaque origin.
      if (asset[1]==='text/javascript') res.setHeader('Access-Control-Allow-Origin','*');
      res.writeHead(200,{'Content-Type':asset[1]+'; charset=utf-8'}).end(bytes);return;
    }
    if (req.method==='GET' && (path==='/oauth/start' || path==='/oauth/callback')) {await oauth(req,res,url);return;}
    if (req.method==='POST' && path.startsWith('/lifecycle/')) {await lifecycle(req,path);res.writeHead(204).end();return;}
    const op=/^\/bridge\/([a-z][a-z.]{1,62})$/.exec(path)?.[1];
    if (!op || header(req,'origin')!=='null') throw missing();
    res.setHeader('Access-Control-Allow-Origin','null');
    res.setHeader('Vary','Origin');
    if (req.method==='OPTIONS') {
      res.writeHead(204,{'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Authorization, Content-Type'}).end();return;
    }
    if (req.method!=='POST') throw missing();
    const token=/^Bearer ([A-Za-z0-9_.-]+)$/.exec(header(req,'authorization'))?.[1]??'';
    const id=candidateInstallation(token);
    const installation=id && await store.getInstall(id);
    const context=installation && installation.enabled && unsign(token,installation.secret,op);
    if (!installation || !context) throw missing();
    // Requests can gain a grant just before an administrator disables the installation.
    // Taskcup's token admission checks the live installation even before the callback arrives.
    await taskcup('/projects?limit=1',installation.apiToken);
    const result=await operation(op,context,data(await rawBody(req)),installation.apiToken);
    res.writeHead(op==='pages.create' || op==='release.publish'?202:200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
  } catch(error) {
    const failure=error instanceof ConfluenceError?error:new ConfluenceError(503,'CONFLUENCE_UNAVAILABLE');
    if (!res.headersSent) res.writeHead(failure.status,{'Content-Type':'application/json'}).end(JSON.stringify({
      error:{code:failure.code,message:errorMessages[failure.code]??'The integration could not complete the request.'},
    }));
  }
});

async function source(job:Job,input:JobInput,token:string) {
  if (job.versionId && 'releaseNotes' in input) {
    await taskcup('/projects/'+job.projectId+'/versions/'+job.versionId,token);
    return releaseStorage(input.releaseNotes);
  }
  if ('issueKey' in input) {
    const item=await issue(job,input.issueKey,token);
    return issueStorage(item.key,taskcupOrigin+'/browse/'+item.key,item.description,input.template,input.locale);
  }
  throw invalid();
}

async function verify(job:Job,token:string,receipt:string) {
  let status:number;
  try {
    const reply=await outbound.request(taskcupApi+'/plugins/remote/verify',{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({receipt,permission:job.issueId?'issue.edit':'releases.manage'}),signal:AbortSignal.timeout(8000),
    });
    status=reply.status;
  } catch {throw new ConfluenceError(503,'TASKCUP_UNAVAILABLE');}
  if (status>=500 || status===429) throw new ConfluenceError(503,'TASKCUP_UNAVAILABLE');
  if (status!==204) throw missing();
}

async function run(job:Job) {
  try {
    const installation=await store.getInstall(job.installationId);
    if (!installation?.enabled) throw missing();
    const receipt=await store.receipt(job);
    if (!receipt) throw missing();
    await verify(job,installation.apiToken,receipt);
    const input=job.input;
    const body=await source(job,input,installation.apiToken);
    const access=await credential(job,job.revision);
    const marker='Taskcup operation: '+job.id;
    const recovered=job.attempts>1 && await confluence.findCreated(access,input.space,input.title,marker);
    if (recovered) {await store.complete(job,recovered);return;}
    await verify(job,installation.apiToken,receipt);
    if ((await store.credential(job))?.revision!==job.revision) throw unconnected();
    const result=await confluence.create(access,{space:input.space,title:input.title,storage:body+'<p>'+marker+'</p>'});
    await store.complete(job,result);
  } catch(error) {
    const failure=error instanceof ConfluenceError?error:new ConfluenceError(503,'CONFLUENCE_UNAVAILABLE');
    await store.complete(job,null,failure.code,(failure.status>=500 || failure.status===429) && job.attempts<5);
  }
}

const active=new Map<string,Promise<void>>();
let claiming=false;
const worker=setInterval(async ()=>{
  if (claiming || active.size>=4) return;
  claiming=true;
  try {
    const job=await store.claim();
    if (!job) return;
    const key=job.ownerId;
    active.set(key,run(job).catch(()=>undefined).finally(()=>active.delete(key)));
  } catch { /* transient database errors leave existing leases recoverable */ }
  finally {claiming=false;}
},300);
const retention=setInterval(()=>void store.purge().catch(()=>undefined),60_000);
const close=()=>{
  clearInterval(worker);
  clearInterval(retention);
  server.close(()=>void Promise.allSettled(active.values()).finally(()=>store.db.pool.end()));
};
process.once('SIGTERM',close);
process.once('SIGINT',close);
server.listen(Number(env.CONFLUENCE_PORT??'3211'),'0.0.0.0',()=>{
  const address=server.address();
  if (address && typeof address!=='string') process.stdout.write('Confluence listening on '+address.port+'\n');
});
