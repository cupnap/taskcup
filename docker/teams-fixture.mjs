import {createServer} from 'node:http';

const apps=new Map();
const keys=new Map();
const record=async request=>{
  const chunks=[];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

function json(response,status,body) {
  response.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
}

createServer(async (request,response)=>{
  try {
    const url=new URL(request.url,'http://teams-fixture:8054');
    if (url.pathname==='/health') return json(response,200,{ok:true});
    if (url.pathname==='/fixture/register' && request.method==='POST') {
      const config=JSON.parse(await record(request));
      if (apps.size>=24) {
        const [oldest,previous]=apps.entries().next().value;
        apps.delete(oldest);
        for (const key of previous.keys) keys.delete(key.kid);
      }
      apps.set(config.appId,{...config,activities:[],tokenRequests:0,memberRequests:0});
      for (const key of config.keys) keys.set(key.kid,key);
      return json(response,201,{});
    }
    const switchMatch=/^\/fixture\/(pause|resume)\/([^/]+)$/.exec(url.pathname);
    if (switchMatch && request.method==='POST') {
      const config=apps.get(switchMatch[2]);
      if (!config) return json(response,404,{});
      config.paused=switchMatch[1]==='pause';
      return json(response,200,{ok:true});
    }
    if (url.pathname.startsWith('/fixture/state/')) {
      const config=apps.get(url.pathname.split('/').at(-1));
      if (!config) return json(response,404,{});
      return json(response,200,{activities:config.activities,tokenRequests:config.tokenRequests,memberRequests:config.memberRequests});
    }
    if (url.pathname==='/v1/.well-known/openidconfiguration') return json(response,200,{
      issuer:'https://api.botframework.com',
      authorization_endpoint:'https://botframework.example.test',
      jwks_uri:'https://login.botframework.com/v1/.well-known/keys',
      id_token_signing_alg_values_supported:['RS256'],
      token_endpoint_auth_methods_supported:['private_key_jwt'],
    });
    if (url.pathname==='/v1/.well-known/keys') return json(response,200,{keys:[...keys.values()]});
    const tenant=/^\/([0-9a-f-]+)\/oauth2\/v2\.0\/token$/.exec(url.pathname)?.[1];
    if (tenant && request.method==='POST') {
      const form=new URLSearchParams(await record(request));
      const config=apps.get(form.get('client_id'));
      if (!config || tenant!==config.tenantId || form.get('client_secret')!==config.clientSecret ||
        form.get('scope')!=='https://api.botframework.com/.default' || form.get('grant_type')!=='client_credentials')
        return json(response,401,{error:'invalid_client'});
      config.tokenRequests++;
      return json(response,200,{token_type:'Bearer',expires_in:3600,ext_expires_in:3600,access_token:'fixture.'+config.appId});
    }
    const path=/^\/[a-z]+(?:\/[0-9a-f-]+)?\/v3\/conversations\/([^/]+)\/(activities|members|pagedmembers)$/.exec(url.pathname);
    if (!path) return json(response,404,{});
    const config=apps.get(request.headers.authorization?.match(/^Bearer fixture\.(.+)$/)?.[1]);
    if (!config) return json(response,401,{});
    if (config.paused) return json(response,503,{error:'fixture_unavailable'});
    const externalId=decodeURIComponent(path[1]);
    if (path[2]==='activities' && request.method==='POST') {
      const activity=JSON.parse(await record(request));
      if (activity.type!=='message' || activity.textFormat!=='plain' || typeof activity.text!=='string' ||
          activity.from?.id!=='28:'+config.appId || activity.conversation?.id!==externalId)
        return json(response,400,{});
      if (activity.text==='Лимит') return response.writeHead(429,{'retry-after':'60'}).end();
      config.activities.push(activity);
      if (activity.text==='Проверка сетевого сбоя' && !config.lostResponse) {
        config.lostResponse=true;
        return response.destroy();
      }
      return json(response,201,{id:String(config.activities.length)});
    }
    if (request.method!=='GET') return json(response,405,{});
    config.memberRequests++;
    const owner={id:'29:AtR3NR29',name:'Пример Участника Teams',tenantId:config.tenantId,aadObjectId:config.appId,role:'user'};
    if (path[2]==='members') return json(response,200,[owner]);
    if (!url.searchParams.get('continuationToken')) return json(response,200,{members:[owner],continuationToken:'next/+?'});
    if (url.searchParams.get('continuationToken')!=='next/+?') return json(response,400,{});
    return json(response,200,{members:[{id:'29:BtR3NR30',name:'Пример Другого Участника',tenantId:externalId.includes('foreign') ?
      '00000000-0000-4000-8000-000000000000':config.tenantId}],continuationToken:null});
  } catch {
    json(response,500,{error:'invalid_fixture_request'});
  }
}).listen(8054,'0.0.0.0');
