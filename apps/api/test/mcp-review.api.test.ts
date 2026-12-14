import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';
import {oauthFixture,type Tokens} from './fixtures/oauth';

test('hidden vs missing objects: identical MCP errors for an outsider',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query("UPDATE mcp_settings SET groups='{read,search,write,delete,manage}'");
  const owner=await issueToolClient(f,f.admin,['write','project:admin'],false);
  const issue=await owner<{key:string;id:string}>('createIssue',{projectId:f.main.id,title:'Секретная поставка'});
  const board=await owner<{id:string}>('createBoard',{projectId:f.main.id,fields:{kind:'scrum',name:'Склад'}});
  const own=await f.project('OUTS',f.outsider);
  const out=await issueToolClient(f,f.outsider,['write','project:admin'],false);
  const mine=await out<{key:string}>('createIssue',{projectId:own.id,title:'Моя'});
  const rnd=randomUUID();
  const cases:[string,Record<string,unknown>,Record<string,unknown>][]=[
    ['getProject',{projectId:f.main.id},{projectId:rnd}],
    ['getProjectBoards',{projectId:f.main.id},{projectId:rnd}],
    ['getProjectStatuses',{projectId:f.main.id},{projectId:rnd}],
    ['getProjectWorkflow',{projectId:f.main.id},{projectId:rnd}],
    ['createComponent',{projectId:f.main.id,fields:{name:'К'}},{projectId:rnd,fields:{name:'К'}}],
    ['createVersion',{projectId:f.main.id,fields:{name:'В'}},{projectId:rnd,fields:{name:'В'}}],
    ['createBoard',{projectId:f.main.id,fields:{kind:'kanban',name:'Д'}},{projectId:rnd,fields:{kind:'kanban',name:'Д'}}],
    ['createIssue',{projectId:f.main.id,title:'x'},{projectId:rnd,title:'x'}],
    ['updateProject',{projectId:f.main.id,fields:{name:'x'}},{projectId:rnd,fields:{name:'x'}}],
    ['getBoard',{boardId:board.id},{boardId:rnd}],
    ['createSprint',{boardId:board.id,fields:{name:'S'}},{boardId:rnd,fields:{name:'S'}}],
    ['getIssue',{issueKey:issue.key},{issueKey:'SHIP-9999'}],
    ['getIssue',{issueKey:issue.id},{issueKey:rnd}],
    ['editIssue',{issueKey:issue.key,fields:{title:'y'}},{issueKey:'SHIP-9999',fields:{title:'y'}}],
    ['addCommentToIssue',{issueKey:issue.key,body:'z'},{issueKey:'SHIP-9999',body:'z'}],
    ['getIssueDevelopment',{issueKey:issue.key},{issueKey:'SHIP-9999'}],
    ['deleteIssue',{issueKey:issue.key},{issueKey:'SHIP-9999'}],
    ['createIssueLink',{issueKey:mine.key,targetKey:issue.key,type:'blocks'},{issueKey:mine.key,targetKey:'SHIP-9999',type:'blocks'}],
    ['uploadAttachmentToIssue',{issueKey:issue.key,filename:'a.txt',contentBase64:'YQ=='},{issueKey:'SHIP-9999',filename:'a.txt',contentBase64:'YQ=='}],
  ];
  for(const [name,hidden,missing] of cases){
    const actual=await out<{status:number}>(name,hidden,false);
    assert.equal(actual.status,404,name);
    assert.deepEqual(actual,await out(name,missing,false),name);
  }
  assert.equal((await f.db.pool.query('SELECT title FROM issues WHERE id=$1 AND deleted_at IS NULL',[issue.id])).rows[0]?.title,
    'Секретная поставка');
});

test('MCP domain rules require the configured browser origin and identify server-side OAuth clients',async t=>{
  const f=await oauthFixture(t,true);
  const {access_token}=await response<Tokens>(await f.form('token',{grant_type:'client_credentials',scope:'read',resource:'http://taskcup.test/mcp'}),200);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Браузер',scopes:['read']}),201);
  const discover=async(origin?:string,token=access_token)=>{
    const method='server/discover',version='2026-07-28';
    const res=await fetch(new URL('/mcp',f.base),{method:'POST',headers:{authorization:'Bearer '+token,
      'content-type':'application/json',accept:'application/json, text/event-stream','mcp-method':method,
      'mcp-protocol-version':version,...(origin===undefined?{}:{origin})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,
      params:{_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}})});
    return [res.status,res.headers.get('access-control-allow-origin')];
  };
  const webClient='https://vscode.dev';
  const preflight=()=>fetch(new URL('/mcp',f.base),{method:'OPTIONS',headers:{origin:webClient,'access-control-request-method':'POST'}});
  const active=await preflight();
  assert.equal(active.status,204);
  assert.equal(active.headers.get('access-control-allow-origin'),webClient);
  await f.db.pool.query("UPDATE mcp_settings SET registration_origins=array_remove(registration_origins,$1)",[webClient]);
  assert.equal((await preflight()).status,403);
  assert.deepEqual(await discover('http://taskcup.test'),[200,'http://taskcup.test']);
  assert.deepEqual(await discover('https://foreign.example.test'),[403,null]);
  assert.deepEqual(await discover('null'),[403,null]);
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{app.example.test}'");
  for(const origin of ['https://app.example.test','https://app.example.test:8443','http://taskcup.test'])
    assert.deepEqual(await discover(origin),[200,origin]);
  for(const origin of ['https://APP.example.test','http://app.example.test','https://other.app.example.test'])
    assert.deepEqual(await discover(origin),[403,null]);
  assert.deepEqual(await discover(),[200,null]);
  assert.deepEqual(await discover(undefined,secret),[403,null]);
});
test('audit rows for MCP reads, writes, denied writes and search',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query("UPDATE mcp_settings SET groups='{read,search,write,delete}'");
  const call=await issueToolClient(f,f.member,['write'],false);
  const {key}=await call<{key:string;id:string}>('createIssue',{projectId:f.main.id,title:'Аудит'});
  const c=await call<{id:string;version:number}>('addCommentToIssue',{issueKey:key,body:'первый'});
  await call('addOrEditIssueComment',{issueKey:key,commentId:c.id,version:c.version,body:'второй'});
  await call('editIssue',{issueKey:key,fields:{title:'Аудит 2'}});
  await call('watchIssue',{issueKey:key,watching:false});
  await call('deleteComment',{issueKey:key,commentId:c.id});
  await call('getIssue',{issueKey:key});
  await call('searchIssuesUsingTql',{tql:'project = SHIP'});
  await call('deleteIssue',{issueKey:key},false);
  const viewer=await issueToolClient(f,f.viewer,['write'],false);
  await viewer('editIssue',{issueKey:key,fields:{title:'чужое'}},false);
  const {rows}=await f.db.pool.query<{route:string;credential_id:string;project_id:string|null;method:string}>(
    "SELECT * FROM audit_entries WHERE via='mcp' ORDER BY at,id");
  assert.deepEqual(rows.map(row=>row.route),['createIssue','addCommentToIssue','addOrEditIssueComment','editIssue',
    'watchIssue','deleteComment','getIssue','searchIssuesUsingTql'].map(tool=>'/mcp/'+tool));
  assert.ok(rows.every(row=>row.method==='POST' && row.credential_id));
  assert.ok(rows.slice(0,-1).every(row=>row.project_id===f.main.id));
  assert.doesNotMatch(JSON.stringify(rows),/trk_[A-Za-z0-9_-]{43}|первый|второй/);
});

test('invalid issue text, dates, paging and issue keys return client errors without changing project data',async t=>{
  const f=await issueFixture(t);
  const call=await issueToolClient(f,f.member,['write'],false);
  const {key}=await call<{key:string}>('createIssue',{projectId:f.main.id,title:'Маршрут доставки'});
  const samples:[string,Record<string,unknown>][]=[
    ['getIssue',{issueKey:'SHIP-2147483648'}],
    ['getIssueChildren',{issueKey:key,limit:'not-a-number'}],
    ['createIssue',{projectId:f.main.id,title:'Доставка',dueDate:'99999-01-01'}],
    ['searchIssuesUsingTql',{tql:'created > "2026-13-45"'}],
  ];
  for(const title of ['a\u0000b','a\ud800b']){
    samples.push(['createIssue',{projectId:f.main.id,title}],['addCommentToIssue',{issueKey:key,body:title}],
      ['searchIssuesUsingTql',{tql:'summary ~ "'+title+'"'}]);
  }
  for(const [name,args] of samples) assert.equal((await call<{status:number}>(name,args,false)).status,400,name);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
});

test('concurrent TQL searches at a small configured budget return results or Retry-After and only audit successes',async t=>{
  const previous=process.env.MCP_RATE_LIMIT,wait=process.env.MCP_RATE_WAIT_MS;
  process.env.MCP_RATE_LIMIT='2';
  process.env.MCP_RATE_WAIT_MS='50';
  t.after(()=>{
    if(previous===undefined) delete process.env.MCP_RATE_LIMIT; else process.env.MCP_RATE_LIMIT=previous;
    if(wait===undefined) delete process.env.MCP_RATE_WAIT_MS; else process.env.MCP_RATE_WAIT_MS=wait;
  });
  const f=await issueFixture(t);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Поиск',scopes:['read']}),201);
  const version='2026-07-28',method='tools/call',name='searchIssuesUsingTql';
  const search=(id:number)=>fetch(new URL('/mcp?tools=all',f.base),{method:'POST',headers:{authorization:'Bearer '+secret,
    'content-type':'application/json',accept:'application/json, text/event-stream','mcp-method':method,'mcp-name':name,'mcp-protocol-version':version},
    body:JSON.stringify({jsonrpc:'2.0',id,method,params:{name,arguments:{tql:'ORDER BY key'},_meta:{
      'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}})});
  const results=await Promise.all([search(1),search(2),search(3)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,200,429]);
  for(const r of results){
    if(r.status===429) assert.ok(Number(r.headers.get('Retry-After'))>0);
    else assert.ok(Array.isArray((await r.json()).result.structuredContent.data.items));
  }
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE route='/mcp/searchIssuesUsingTql'")).rowCount,2);
});
