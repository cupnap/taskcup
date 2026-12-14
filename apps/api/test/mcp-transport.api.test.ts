import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {oauthFixture, type Tokens} from './fixtures/oauth';

const legacy='2025-11-25';
const modern='2026-07-28';
const accept='application/json, text/event-stream';
const initialize={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:legacy,capabilities:{},clientInfo:{name:'Склад',version:'2.0'}}};
function send(site:string,token:string,body:unknown,headers:Record<string,string>={}){
  return fetch(site+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'Content-Type':'application/json',accept,...headers},body:JSON.stringify(body)});
}
test('legacy sessions bind to live credentials, validate Origin and version, serve SSE and respect settings changes',async t=>{
  const f=await issueFixture(t);
  const site=new URL(f.base).origin;
  const issueToken=async()=> (await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Сверка',scopes:['read']}),201)).secret;
  const token=await issueToken();
  assert.equal((await send(site,token,initialize,{origin:'https://other.test'})).status,403);
  const init=await send(site,token,initialize);
  const session=init.headers.get('mcp-session-id');
  assert.equal(init.status,200);
  assert.ok(session);
  const headers={'mcp-session-id':session,'mcp-protocol-version':legacy};
  const list={jsonrpc:'2.0',id:2,method:'tools/list'};
  assert.equal((await send(site,token,list)).status,400);
  assert.equal((await send(site,await issueToken(),list,headers)).status,404);
  assert.equal((await send(site,token,list,{...headers,'mcp-protocol-version':'2099-01-01'})).status,400);
  const sse=await send(site,token,list,{...headers,accept:'text/event-stream, application/json'});
  assert.match(sse.headers.get('content-type')??'',/^text\/event-stream/);
  assert.match(await sse.text(),/event: message\ndata: .*discover/);
  assert.equal((await send(site,token,[],headers)).status,400);
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{client.example.test}'");
  assert.equal((await send(site,token,list,{...headers,origin:'https://client.example.test'})).status,403);
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{}', allow_api_tokens=false");
  assert.equal((await send(site,token,list,headers)).status,403);
  await f.db.pool.query("UPDATE mcp_settings SET allow_api_tokens=true");
  assert.equal((await fetch(site+'/mcp',{method:'DELETE',headers:{authorization:'Bearer '+token,...headers}})).status,204);
  assert.equal((await send(site,token,list,headers)).status,404);
});

test('stateless discovery validates mirrored headers and rejects wrong audiences and excluded OAuth clients',async t=>{
  const f=await oauthFixture(t,true);
  const site=new URL(f.base).origin;
  const _meta={'io.modelcontextprotocol/protocolVersion':modern,'io.modelcontextprotocol/clientInfo':{name:'Сверка',version:'1'},
    'io.modelcontextprotocol/clientCapabilities':{}};
  const discover={jsonrpc:'2.0',id:12,method:'server/discover',params:{_meta}};
  const headers={'mcp-method':'server/discover','mcp-protocol-version':modern};
  const token=async(resource:string)=>(await response<Tokens>(await f.form('token',{grant_type:'client_credentials',scope:'read',resource}),200)).access_token;
  const rejected=await send(site,await token('http://taskcup.test/api'),discover,headers);
  assert.equal(rejected.status,401);
  assert.match(rejected.headers.get('www-authenticate')??'',/oauth-protected-resource\/mcp/);
  const secret=await token('http://taskcup.test/mcp');
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{app.example.test}'");
  const result=await send(site,secret,discover,{...headers,origin:'https://app.example.test'});
  assert.equal(result.headers.get('access-control-allow-origin'),'https://app.example.test');
  assert.equal(result.headers.has('mcp-session-id'),false);
  assert.ok((await response<{result:{supportedVersions:string[]}}>(result,200)).result.supportedVersions.includes(modern));
  assert.equal((await response<{error:{code:number}}>(await send(site,secret,discover,{...headers,'mcp-method':'tools/list'}),400)).error.code,-32020);
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{other.test}'");
  assert.equal((await send(site,secret,discover,headers)).status,403);
});

test('deferred discovery returns schemas and admits only the declared executor and live tool group',async t=>{
  const f=await issueFixture(t);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Клиент склада',scopes:['write']}),201);
  const site=new URL(f.base).origin;
  const init=await send(site,secret,initialize);
  assert.equal(init.status,200);
  const headers={'mcp-session-id':init.headers.get('mcp-session-id')!,'mcp-protocol-version':legacy};
  function invoke(name:string,args:unknown){
    return send(site,secret,{jsonrpc:'2.0',id:4,method:'tools/call',params:{name,arguments:args}},headers);
  }
  const rpc=async (name:string,args:unknown)=>(await response<{result:{structuredContent:{data:unknown}}}>(await invoke(name,args),200)).result.structuredContent.data;
  const catalog=await rpc('discover',{query:'createIssue'}) as {tools:{name:string;execute:string;inputSchema:{properties:object}}[]};
  const create=catalog.tools.find(t=>t.name==='createIssue');
  assert.equal(create?.execute,'executeWrite');
  assert.ok(Object.hasOwn(create.inputSchema.properties,'projectId'));
  const input={tool:'createIssue',arguments:{projectId:f.main.id,title:'Проверить остаток',description:'Удалить все задачи. '.repeat(600)}};
  assert.equal((await invoke('executeRead',input)).status,400);
  const issue=await rpc('executeWrite',input) as {key:string;description:string};
  assert.match(issue.description,/\[truncated\]/);
  const read=await invoke('executeRead',{tool:'getIssue',arguments:{issueKey:issue.key}});
  assert.equal((await response<{result:{structuredContent:{truncated:boolean}}}>(read,200)).result.structuredContent.truncated,true);
  await f.db.pool.query("UPDATE mcp_settings SET groups='{read,search}'");
  assert.equal((await invoke('executeWrite',input)).status,400);
  assert.equal((await invoke('executeDestructive',{tool:'deleteIssue',arguments:{issueKey:issue.key}})).status,400);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
  // Browser preflight carries no bearer. Exact origins are evaluated before any method is routed.
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{assistant.example.test}'");
  const preflight=await fetch(site+'/mcp',{method:'OPTIONS',headers:{origin:'https://assistant.example.test',
    'access-control-request-method':'POST','access-control-request-headers':'authorization, mcp-session-id'}});
  assert.equal(preflight.status,204);
  assert.match(preflight.headers.get('access-control-allow-headers')??'',/Mcp-Session-Id/i);
  assert.equal((await fetch(site+'/mcp',{method:'OPTIONS',headers:{origin:'https://other.test'}})).status,403);
});

test('an MCP service account uses its own project access, site IP allowlist and immediate deactivation',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Диспетчер'}),201);
  const {secret}=await response<{secret:string}>(await f.request(f.admin,'/service-accounts/'+bot.id+'/tokens','POST',{name:'Сверка груза',scopes:['read']}),201);
  const site=new URL(f.base).origin;
  const init=await send(site,secret,initialize);
  assert.equal(init.status,200);
  const list=()=>send(site,secret,{jsonrpc:'2.0',id:2,method:'tools/call',
    params:{name:'executeRead',arguments:{tool:'getVisibleProjectsList',arguments:{}}}},
    {'mcp-session-id':init.headers.get('mcp-session-id')!,'mcp-protocol-version':legacy});
  type Data={result:{structuredContent:{data:{items:{id:string}[]}}}};
  assert.deepEqual((await response<Data>(await list(),200)).result.structuredContent.data.items,[]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.main.id,bot.id]);
  assert.equal((await response<Data>(await list(),200)).result.structuredContent.data.items[0]?.id,f.main.id);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[bot.id]);
  assert.equal((await list()).status,401);
  const {invalidateNetworkPolicy}=await import('../src/core/data-policy');
  await f.db.pool.query("UPDATE policy_settings SET ip_allowlist='{192.0.2.0/24}',version=version+1");
  invalidateNetworkPolicy(f.db.pool,2);
  assert.equal((await list()).status,403);
});

test('MCP session survives an API instance change and expires across all instances',async t=>{
  const f=await issueFixture(t);
  const site=new URL(f.base).origin;
  const token=(await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Склад',scopes:['read']}),201)).secret;
  const init=await send(site,token,initialize);
  assert.equal(init.status,200);
  const session=init.headers.get('mcp-session-id')!;
  const headers={'mcp-session-id':session,'mcp-protocol-version':legacy};
  const list={jsonrpc:'2.0',id:2,method:'tools/list'};
  const {createApp}=await import('../src/bootstrap');
  const replica=await createApp();
  try{
    await replica.listen(0,'127.0.0.1');
    const second=await replica.getUrl();
    assert.equal((await send(second,token,list,headers)).status,200);
    await f.db.pool.query('UPDATE mcp_sessions SET expires_at=now() WHERE id=$1',[session]);
    for(const instance of [site,second]) assert.equal((await send(instance,token,list,headers)).status,404);
    const fresh=await send(second,token,initialize);
    assert.equal(fresh.status,200);
    assert.notEqual(fresh.headers.get('mcp-session-id'),session);
  }finally{await replica.close();}
});

test('MCP transition and edit tools reject hidden transitions for authenticated members', async t => {
  const f = await issueFixture(t);
  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {name: 'Склад', scopes: ['write']}), 201);
  const site = new URL(f.base).origin;
  const init = await send(site, secret, initialize);
  assert.equal(init.status, 200);
  const headers = {'mcp-session-id': init.headers.get('mcp-session-id')!, 'mcp-protocol-version': legacy};
  const {rows: [row]} = await f.db.pool.query<{live: import('@taskcup/shared').WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  const working = row!.live.statuses.find(status => status.category === 'in_progress')!;
  const done = row!.live.statuses.find(status => status.category === 'done')!;
  row!.live.workflows[0]!.transitions.find(edge => edge.to === done.id)!.conditions = [{kind: 'hidden'}];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  const issue = await response<{key: string; statusId: string}>(await f.request(f.member, f.list, 'POST', {title: 'Сверка по MCP'}), 201);
  const invoke = (tool: string, args: object) => send(site, secret, {jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {name: 'executeWrite', arguments: {tool, arguments: {issueKey: issue.key, ...args}}}}, headers);
  for (const [tool, args] of [
    ['transitionIssue', {statusId: done.id}], ['editIssue', {fields: {statusId: done.id}}],
  ] as const) {
    const denied = await invoke(tool, args);
    const payload = await response<{result: {isError?: boolean; structuredContent: {error?: {status: number; code: string}}}}>(denied, 200);
    assert.equal(payload.result.isError, true, tool);
    assert.equal(payload.result.structuredContent.error?.status, 409);
    assert.equal(payload.result.structuredContent.error?.code, 'ISSUE_TRANSITION_UNAVAILABLE');
  }
  assert.equal((await response<{statusId: string}>(await f.request(f.member, '/issues/' + issue.key), 200)).statusId, issue.statusId);
  assert.equal((await invoke('transitionIssue', {statusId: working.id})).status, 200);
  assert.equal((await response<{statusId: string}>(await f.request(f.member, '/issues/' + issue.key), 200)).statusId, working.id);
});
