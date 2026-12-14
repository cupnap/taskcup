import {createServer} from 'node:http';

const requests=[];
const failedUnfurls=new Set();
const expectedClient='12345.67890';
const expectedSecret='slack-test-oauth-secret';
const token='xoxb-12345-67890-localSlackBotToken';
const appId='A123ABC456';
const team='T123ABC456';
const bot='U123BOT456';
const dm='D123ABC456';

createServer(async (req,res)=>{
  const url=new URL(req.url,'http://slack-fixture:9225');
  const reply=(data,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
  if (url.pathname==='/health') return reply({ok:true});
  if (url.pathname==='/observed') return reply(requests);
  const chunks=[];
  for await (const chunk of req) chunks.push(chunk);
  const body=Buffer.concat(chunks).toString('utf8');
  const method=url.pathname.slice('/api/'.length);
  if (method==='oauth.v2.access') {
    const params=new URLSearchParams(body);
    if (req.method!=='POST'||req.headers.authorization!=='Basic '+Buffer.from(expectedClient+':'+expectedSecret).toString('base64')||
      !params.get('code')||!params.get('redirect_uri')?.endsWith('/oauth/callback')) return reply({ok:false,error:'invalid_code'});
    requests.push({method,code:params.get('code')});
    if (params.get('code')==='service-down') return reply({ok:false},503);
    const isEnterprise=params.get('code')==='enterprise';
    return reply({ok:true,access_token:token,token_type:'bot',scope:'commands,chat:write,links:read,links:write,channels:read,groups:read,im:write',
      bot_user_id:bot,app_id:params.get('code')==='wrong-app'?'AOTHER456':appId,
      team:isEnterprise?null:{id:params.get('code')==='other-tenant'?'TOTHER456':team,name:'Операции'},
      enterprise:isEnterprise?{id:'E123ABC456',name:'Организация'}:null,is_enterprise_install:isEnterprise,
      authed_user:{id:'U123ABC456'}});
  }
  if (req.headers.authorization!=='Bearer '+token) return reply({ok:false,error:'invalid_auth'});
  if (method==='conversations.info') {
    const channel=url.searchParams.get('channel');
    requests.push({method,channel});
    return reply({ok:true,channel:{id:channel,is_channel:true,is_group:false,is_im:false,is_mpim:false,
      is_private:channel!=='C123PUBLIC',is_ext_shared:channel==='C123SHARED',is_org_shared:false,
      is_archived:false,name:channel==='C123QA44'?'сверка-поставок':'logistics',shared_team_ids:channel==='C123SHARED'?[team,'TOTHER456']:[team],parent_conversation:null}});
  }
  if (method==='conversations.members') {
    const channel=url.searchParams.get('channel');
    const cursor=url.searchParams.get('cursor');
    requests.push({method,channel,cursor});
    return reply({ok:true,members:cursor?['W019ABC456']:['U123ABC456',bot],response_metadata:{next_cursor:cursor?null:'e3VzZXJ9='}});
  }
  let input;
  try { input=JSON.parse(body); }
  catch {
    return reply({ok:false,error:'invalid_json'});
  }
  requests.push({method,input});
  if (method==='conversations.open') {
    if (typeof input.users!=='string') return reply({ok:false,error:'invalid_arguments'});
    return reply({ok:true,channel:{id:input.users==='U123ABC456'?dm:'D123OTHER4'}});
  }
  if (method==='views.open') {
    if (typeof input.trigger_id!=='string'||input.view?.type!=='modal') return reply({ok:false,error:'invalid_arguments'});
    return reply({ok:true,view:{id:'V123ABC456',...input.view}});
  }
  if (method==='chat.unfurl') {
    if (typeof input.unfurls!=='object'||!(input.channel&&input.ts||input.unfurl_id&&input.source)) return reply({ok:false,error:'invalid_arguments'});
    if (input.unfurl_id?.startsWith('once-unavailable.')&&!failedUnfurls.has(input.unfurl_id)) {
      failedUnfurls.add(input.unfurl_id);
      return reply({ok:false},503);
    }
    return reply({ok:true});
  }
  if (method==='chat.postMessage') {
    if (input.text==='Лимит Slack 429') return res.writeHead(429,{'retry-after':'60'}).end();
    if (input.text?.startsWith('Задержанный ответ ')) await new Promise(resolve=>setTimeout(resolve,1800));
    if (typeof input.channel!=='string'||typeof input.text!=='string') return reply({ok:false,error:'invalid_arguments'});
    return reply({ok:true,channel:input.channel,ts:'1516229207.000133',message:{type:'message',bot_id:'B123BOT456',text:input.text}});
  }
  reply({ok:false,error:'unknown_method'},404);
}).listen(9225,'0.0.0.0');
