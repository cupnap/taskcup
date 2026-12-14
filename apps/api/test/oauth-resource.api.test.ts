import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {test} from 'node:test';
import {AccessService} from '../src/core';
import {oauthFixture,type Tokens} from './fixtures/oauth';
import {issueFixture,response} from './issues-fixture';

const origin='http://taskcup.test';
const mcp=origin+'/mcp';
const api=origin+'/api';
type Fixture=Awaited<ReturnType<typeof oauthFixture>>;
function start(f:Fixture,params:Record<string,string>) {
  return fetch(f.base+'/oauth/authorize?'+new URLSearchParams(params),
    {headers:{cookie:f.member.cookie},redirect:'manual'}).then(async res=>{
    assert.equal(res.status,303);
    return new URL(res.headers.get('location')!);
  });
}

test('MCP client completes PKCE with RFC 8707 resource, extension parameters and audience-bound refresh',async t=>{
  const f=await oauthFixture(t);
  const params={...f.params,resource:mcp,client_trace:'данные клиента'};
  const consent=await start(f,params);
  assert.equal(consent.pathname,'/oauth/consent');
  assert.equal(consent.searchParams.get('resource'),mcp);
  assert.equal(consent.searchParams.has('client_trace'),false);
  const review=await response<{resource:string;review_token:string}>(await f.request(f.member,'/oauth/consent'+consent.search),200);
  assert.equal(review.resource,mcp);
  await response(await f.request(f.member,'/oauth/consent','POST',{...params,resource:api,allow:true,review_token:review.review_token}),409);
  const decision=await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',
    {...params,allow:true,review_token:review.review_token}),200);
  const code=new URL(decision.url).searchParams.get('code')!;
  assert.deepEqual(await response(await f.exchange(code,{resource:api}),400),{error:'invalid_target'});
  const pair=await response<Tokens>(await f.exchange(code,{resource:mcp,extension_parameter:'future'}),200);
  assert.equal((await response<{aud:string}>(await f.form('introspect',{token:pair.access_token}),200)).aud,mcp);
  assert.equal((await fetch(f.base+'/projects',{headers:{authorization:'Bearer '+pair.access_token}})).status,401);
  const access=f.app.get(AccessService);
  assert.equal((await access.authenticateBearer('Bearer '+pair.access_token,'127.0.0.1',mcp))?.id,f.member.id);
  const refresh={grant_type:'refresh_token',refresh_token:pair.refresh_token};
  assert.deepEqual(await response(await f.form('token',{...refresh,resource:origin}),400),{error:'invalid_target'});
  const next=await response<Tokens>(await f.form('token',refresh),200);
  assert.equal((await response<{aud:string}>(await f.form('introspect',{token:next.access_token}),200)).aud,mcp);
  const other=await start(f,{...f.params,scope:'read',prompt:'none',resource:api});
  assert.equal(other.searchParams.get('error'),'consent_required');
  const taskcup=await response<Tokens>(await f.exchange(await f.code()),200);
  assert.equal((await f.introspect(next.access_token)).active,true);
  assert.equal(await access.authenticateBearer('Bearer '+taskcup.access_token,'127.0.0.1',mcp),null);
  const grants=await response<{items:{id:string;resource:string}[]}>(await f.request(f.member,'/profile/oauth/grants'),200);
  assert.deepEqual(grants.items.map(g=>g.resource).sort(),[origin,mcp]);
  const grant=grants.items.find(g=>g.resource===mcp)!;
  await response(await f.request(f.member,'/profile/oauth/grants/'+grant.id,'DELETE'),204);
  assert.equal((await f.introspect(next.access_token)).active,false);
  assert.equal((await f.introspect(taskcup.access_token)).active,true);
});

test('authorization rejects unregistered and malformed resource identifiers with invalid_target',async t=>{
  const f=await oauthFixture(t);
  for (const resource of ['/relative',mcp+'#fragment',api+'?duplicate=1',origin+'/mcp/other','https://other.test/api','']) {
    assert.equal((await start(f,{...f.params,resource})).searchParams.get('error'),'invalid_target',resource);
  }
});

test('machine and legacy grants expose their audience and only Taskcup API grants authenticate to REST',async t=>{
  const f=await oauthFixture(t,true);
  const input={grant_type:'client_credentials',scope:'read',extension:'future'};
  assert.deepEqual(await response(await f.form('token',{...input,resource:'https://unregistered.test'}),400),{error:'invalid_target'});
  for (const resource of [undefined,origin,api,mcp]) {
    const pair=await response<Tokens>(await f.form('token',resource?{...input,resource}:input),200);
    const meta=await response<{active:boolean;aud:string}>(await f.form('introspect',{token:pair.access_token}),200);
    assert.equal(meta.active,true);
    assert.equal(meta.aud,resource??origin);
    assert.equal((await fetch(f.base+'/projects',{headers:{authorization:'Bearer '+pair.access_token}})).status,resource===mcp?401:200);
  }
});

test('MCP and REST protected resource metadata are discoverable and identify the Taskcup authorization server',async t=>{
  const f=await oauthFixture(t);
  for (const path of ['','/api','/mcp']) {
    const metadata='/.well-known/oauth-protected-resource'+path;
    const res=await fetch(f.base.replace(/\/api$/,'')+metadata,{headers:{host:'untrusted.test',origin:'https://app.example.test'}});
    const doc=await response<{resource:string;authorization_servers:string[];bearer_methods_supported:string[];scopes_supported:string[]}>(res,200);
    assert.equal(res.headers.get('access-control-allow-origin'),'*');
    assert.deepEqual(doc.authorization_servers,[origin]);
    assert.equal(doc.resource,origin+path);
    assert.deepEqual(doc.bearer_methods_supported,['header']);
    assert.ok(doc.scopes_supported.includes('read'));
  }
  const anonymous=await fetch(f.base+'/projects');
  assert.equal(anonymous.status,401);
  assert.ok(anonymous.headers.get('www-authenticate')?.includes('resource_metadata="'+origin+'/.well-known/oauth-protected-resource/api"'));
});

test('official MCP SDK follows discovery, DCR, PKCE, searches TQL, creates an issue and comments under a refreshed grant',async t=>{
  const f=await issueFixture(t);
  const site=new URL(f.base).origin;
  const call=(token?:string)=>fetch(site+'/mcp',{method:'POST',headers:token?{authorization:'Bearer '+token}:{}});
  const challenge=await call();
  assert.equal(challenge.status,401);
  const advertised=/resource_metadata="([^"]+)"/.exec(challenge.headers.get('www-authenticate')??'')?.[1];
  assert.equal(advertised,origin+'/.well-known/oauth-protected-resource/mcp');
  const local=(url:string)=>site+new URL(url).pathname;
  const resource=await response<{authorization_servers:string[];resource:string}>(await fetch(local(advertised)),200);
  const as=await response<{authorization_endpoint:string;token_endpoint:string;registration_endpoint:string}>(
    await fetch(local(resource.authorization_servers[0]!+'/.well-known/oauth-authorization-server')),200);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Регистратор MCP',scopes:['write']}),201);
  assert.equal((await call(secret)).status,415);
  const redirect_uri='http://localhost:33718/callback';
  const registered=await response<{client_id:string;scope:string;client_secret?:string}>(await fetch(local(as.registration_endpoint),{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({client_name:'Клиент MCP',scope:'read write offline_access',redirect_uris:[redirect_uri],grant_types:['authorization_code','refresh_token'],
      response_types:['code'],token_endpoint_auth_method:'none'})}),201);
  assert.equal(registered.client_secret,undefined);
  assert.ok(registered.scope.split(' ').includes('write'));
  const verifier=randomBytes(32).toString('base64url');
  const params=new URLSearchParams({client_id:registered.client_id,scope:registered.scope,redirect_uri,response_type:'code',
    resource:resource.resource,state:'навигация',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
  const start=await fetch(local(as.authorization_endpoint)+'?'+params,{headers:{cookie:f.member.cookie},redirect:'manual'});
  assert.equal(start.status,303);
  const consent=new URL(start.headers.get('location')!);
  const review=await response<{review_token:string}>(await f.request(f.member,consent.pathname+consent.search),200);
  const decision=await response<{url:string}>(await f.request(f.member,consent.pathname,'POST',
    {...Object.fromEntries(consent.searchParams),review_token:review.review_token,allow:true}),200);
  const token=(body:Record<string,string>)=>fetch(local(as.token_endpoint),{method:'POST',
    body:new URLSearchParams({...body,resource:resource.resource,client_id:registered.client_id})});
  const pair=await response<Tokens>(await token({grant_type:'authorization_code',code_verifier:verifier,
    code:new URL(decision.url).searchParams.get('code')!,redirect_uri}),200);
  assert.equal((await f.app.get(AccessService).authenticateBearer('Bearer '+pair.access_token,'127.0.0.1',mcp))?.id,f.member.id);
  const sessionHeaders={accept:'application/json, text/event-stream','content-type':'application/json'};
  const session=await fetch(site+'/mcp',{method:'POST',headers:{...sessionHeaders,authorization:'Bearer '+pair.access_token},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'Склад',version:'1'}}})});
  assert.equal(session.status,200);
  const next=await response<Tokens>(await token({grant_type:'refresh_token',refresh_token:pair.refresh_token}),200);
  const resumed=await fetch(site+'/mcp',{method:'POST',headers:{...sessionHeaders,authorization:'Bearer '+next.access_token,
    'mcp-session-id':session.headers.get('mcp-session-id')!,'mcp-protocol-version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})});
  assert.ok((await response<{result:{tools:unknown[]}}>(resumed,200)).result.tools.length);
  const transport=new StreamableHTTPClientTransport(new URL(site+'/mcp?tools=all'),{requestInit:{headers:{authorization:'Bearer '+next.access_token}}});
  const client=new Client({name:'taskcup-acceptance',version:'1.0'});
  t.after(()=>client.close());
  await client.connect(transport);
  const tools=[];
  let cursor:string|undefined;
  do {
    const page=await client.listTools({cursor});
    tools.push(...page.tools);
    cursor=page.nextCursor;
  } while(cursor);
  assert.ok(tools.find(tool=>tool.name==='searchIssuesUsingTql')?.annotations?.readOnlyHint);
  assert.ok(!tools.some(tool=>tool.name==='deleteIssue'));
  const search=await client.callTool({name:'searchIssuesUsingTql',arguments:{tql:'project = SHIP'}});
  assert.ok(!search.isError,JSON.stringify(search));
  const issue=await client.callTool({name:'createIssue',arguments:{projectId:f.main.id,title:'Проверить расписание погрузки'}});
  assert.ok(!issue.isError,JSON.stringify(issue));
  const issueKey=(issue.structuredContent as {data:{key:string}}).data.key;
  const comment=await client.callTool({name:'addCommentToIssue',arguments:{issueKey,body:'Груз готов'}});
  assert.ok(!comment.isError,JSON.stringify(comment));
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE via='mcp' AND oauth_client_id=$1 AND route='/mcp/addCommentToIssue'",[registered.client_id])).rowCount,1);
  await transport.terminateSession();
  assert.equal((await fetch(f.base+'/projects',{headers:{authorization:'Bearer '+next.access_token}})).status,401);
});
