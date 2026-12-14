import {randomUUID} from 'node:crypto';
import {createServer, type IncomingMessage} from 'node:http';

const spaces=[{id:123456,key:'BOOK',name:'Логистика',status:'current',type:'global'}];
type Content={id:string;type:'page';status:'current';title:string;body:{storage:{value:string;representation:'storage'}};space:{key:string}};
function cloudPage({id,status,title,body}:Content) {
  return {id,status,title,body,spaceId:'123456',parentId:null,subtype:'live',position:0,
    _links:{webui:'/spaces/BOOK/pages/'+id}};
}
const pagesByToken=new Map<string,Content[]>();
const cloudTokens=new Set<string>();
let count=1_000;
const interrupted=new Set<string>();
const unavailable=new Set<string>();
const cloudSite='https://confluence-cloud.example.test';
const cloudId='1324a887-45db-1bf4-1e99-ef0ff456d421';
const cloudScopes=['read:page:confluence','write:page:confluence','read:space:confluence','read:content-details:confluence'];
async function body(req:IncomingMessage) {
  const buffers:Buffer[]=[];
  for await (const chunk of req) buffers.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(buffers).toString('utf8'));
}
createServer(async (req,res)=>{
  const url=new URL(req.url??'/','http://confluence-fixture:3220');
  function json(status:number,value:unknown) {
    res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  }
  if (url.pathname==='/health') {res.writeHead(204).end();return;}
  if (url.pathname==='/authorize' && req.method==='GET') {
    try {
      const redirect = new URL(url.searchParams.get('redirect_uri')??'');
      const state = url.searchParams.get('state');
      if (!state || redirect.hostname!=='127.0.0.1' || redirect.pathname!=='/oauth/callback' ||
          url.searchParams.get('audience')!=='api.atlassian.com' || url.searchParams.get('client_id')!=='confluence-fixture-client' ||
          url.searchParams.get('response_type')!=='code' || url.searchParams.get('prompt')!=='consent') {
        json(400,{error:'invalid_request'});return;
      }
      redirect.searchParams.set('code','fixture-cloud-code');
      redirect.searchParams.set('state',state);
      res.writeHead(303,{Location:redirect.href}).end();return;
    } catch {json(400,{error:'invalid_request'});return;}
  }
  if (url.pathname==='/oauth/token' && req.method==='POST') {
    try {
      const input=await body(req);
      if (input?.grant_type!=='authorization_code' || input?.client_id!=='confluence-fixture-client' ||
          input?.client_secret!=='confluence-fixture-client-secret' || input.code!=='fixture-cloud-code') {
        json(400,{error:'invalid_grant'});return;
      }
      const accessToken='fixture_cloud_access_'+randomUUID();
      cloudTokens.add('Bearer '+accessToken);
      json(200,{access_token:accessToken,refresh_token:'fixture_cloud_refresh_'+randomUUID(),
        expires_in:3600,token_type:'Bearer',scope:cloudScopes.join(' ')});
      return;
    } catch {json(400,{error:'invalid_request'});return;}
  }
  const bearer=req.headers.authorization??'';
  const isCloud=cloudTokens.has(bearer);
  if (!isCloud && !/^Bearer confluence_fixture_[A-Za-z0-9_]+$/.test(bearer)) {
    json(401,{message:'Unauthorized'});return;
  }
  const pages=pagesByToken.get(bearer)??[];
  pagesByToken.set(bearer,pages);
  if (isCloud && url.pathname==='/oauth/token/accessible-resources') {
    json(200,[{id:cloudId,url:cloudSite,name:'Confluence Cloud fixture',scopes:cloudScopes,avatarUrl:cloudSite+'/avatar.png'}]);
    return;
  }
  const cloudPrefix='/ex/confluence/'+cloudId+'/wiki';
  if (isCloud && url.pathname===cloudPrefix+'/api/v2/spaces' && req.method==='GET') {
    json(200,{results:spaces.map(space=>({...space,id:String(space.id),currentActiveAlias:null})),_links:{base:cloudSite}});
    return;
  }
  if (isCloud && req.method==='GET' && url.pathname===cloudPrefix+'/api/v2/spaces/123456/pages') {
    const title=url.searchParams.get('title');
    const status=url.searchParams.get('status');
    const results=pages.filter(page=>(title===null || page.title===title) && (status===null || page.status===status))
      .map(cloudPage);
    json(200,{results,_links:{base:cloudSite+'/wiki'}});return;
  }
  const path=isCloud ? url.pathname.slice(cloudPrefix.length)
    .replace(/^\/api\/v2\/pages(?=\/|$)/,'/content').replace(/^\/rest\/api/,'')
    : url.pathname.replace(/^\/confluence\/rest\/api/,'');
  if (path==='/space' && req.method==='GET') {json(200,{results:spaces,start:0,limit:25,size:spaces.length});return;}
  if (path==='/content/search' && req.method==='GET') {
    const cql=url.searchParams.get('cql')??'';
    const key=/[A-Z][A-Z0-9_]+-\d+/.exec(cql)?.[0]??'';
    const items=pages.filter(page=>key && page.body.storage.value.includes('/browse/'+key))
      .map(({id,type,status,title})=>({id,type,status,title}));
    json(200,{results:items,start:0,limit:25,size:items.length});return;
  }
  if (path==='/content' && req.method==='GET') {
    const items=pages.filter(page=>page.title===url.searchParams.get('title') && page.space.key===url.searchParams.get('spaceKey'));
    json(200,{results:items,start:0,limit:25,size:items.length});return;
  }
  if (path==='/content' && req.method==='POST') {
    try {
      const payload=await body(req);
      const input=isCloud && payload.spaceId==='123456' && payload.status==='current'?{
        title:payload.title,type:'page',space:{key:'BOOK'},body:{storage:payload.body},
      }:payload;
      if (input?.type!=='page' || typeof input.title!=='string' || input.space?.key!=='BOOK' ||
        input.body?.storage?.representation!=='storage' || typeof input.body.storage.value!=='string') {
        json(400,{message:'Invalid request'});return;
      }
      if (pages.some(page=>page.title===input.title)) {json(409,{message:'Duplicate title'});return;}
      if (input.title.startsWith('Проверка отзыва доступа') && !unavailable.has(input.title)) {
        unavailable.add(input.title);
        json(503,{message:'Temporarily unavailable'});return;
      }
      const page={...input,id:String(++count),status:'current'} as Content;
      pages.push(page);
      if (page.title.startsWith('Потерян ответ') && !interrupted.has(page.title)) {
        interrupted.add(page.title);
        req.socket.destroy();return;
      }
      json(200,isCloud?cloudPage(page):page);return;
    } catch {json(400,{message:'Invalid request'});return;}
  }
  const id=/^\/content\/(\d+)$/.exec(path)?.[1];
  if (id==='403') {json(403,{message:'Private space'});return;}
  const content=pages.find(page=>page.id===id);
  if (content) {json(200,isCloud?cloudPage(content):content);return;}
  json(404,{message:'Page not found'});
}).listen(3220,'0.0.0.0');
