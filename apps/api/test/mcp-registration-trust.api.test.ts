import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpSettings} from '@taskcup/shared';
import {oauthFixture,type Tokens} from './fixtures/oauth';
import {issueFixture,response} from './issues-fixture';

test('saving trusted origins retires outstanding grants and pending consent, including client_uri',async t=>{
  const f=await oauthFixture(t,false,'https://claude.ai');
  // Existing grant and client as persisted by a previous release.
  const scopes=['read','offline_access'];
  await f.db.pool.query(`UPDATE oauth_clients SET distributed=false,owner_id=NULL,dynamic_registration=true,
    client_uri='https://chatgpt.com/client',domains='{claude.ai,chatgpt.com}',scopes=$2 WHERE id=$1`,[f.clientId,scopes]);
  const params={...f.params,scope:scopes.join(' '),resource:'http://taskcup.test/mcp'};
  const inspect='/oauth/consent?'+new URLSearchParams(params);
  const {review_token}=await response<{review_token:string}>(await f.request(f.member,inspect),200);
  const {url}=await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',{...params,allow:true,review_token}),200);
  const pair=await response<Tokens>(await f.exchange(new URL(url).searchParams.get('code')!,{resource:params.resource}),200);
  const version='2026-07-28';
  const rpc=(method:string,params:Record<string,unknown>={})=>fetch(new URL('/mcp?tools=all',f.base),{method:'POST',headers:{
    authorization:'Bearer '+pair.access_token,'content-type':'application/json',accept:'application/json, text/event-stream',
    'mcp-method':method,'mcp-protocol-version':version,...(method==='tools/call'?{'mcp-name':String(params.name)}:{})},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,_meta:{
      'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}})});
  // the user granted read access even though write tools are enabled on the server.
  const tools=await response<{result:{tools:{name:string;annotations:{readOnlyHint:boolean}}[]}}>(await rpc('tools/list'),200);
  assert.ok(tools.result.tools.length);
  assert.ok(tools.result.tools.every(tool=>tool.annotations.readOnlyHint));
  const denied=await rpc('tools/call',{name:'createIssue',arguments:{projectId:f.main.id,title:'Проверить доступ'}});
  assert.equal(denied.status,403);
  assert.match(denied.headers.get('www-authenticate')??'',/error="insufficient_scope", scope="write"/);
  const pending=await response<{review_token:string}>(await f.request(f.viewer,inspect),200);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/mcp';
  const current=await response<McpSettings>(await f.request(f.admin,path),200);
  const save=(settings:McpSettings,registrationOrigins:string[])=>f.request(f.admin,path,'PUT',{...settings,registrationOrigins});
  const next=await response<McpSettings>(await save(current,['https://claude.ai']),200);
  const active=()=>f.db.pool.query('SELECT FROM oauth_grants WHERE client_id=$1 AND revoked_at IS NULL',[f.clientId]);
  assert.equal((await active()).rowCount,0);
  const call=()=>rpc('tools/list');
  assert.equal((await call()).status,401);
  await response(await f.form('token',{grant_type:'refresh_token',refresh_token:pair.refresh_token}),400);
  await response(await f.request(f.viewer,'/oauth/consent','POST',{...params,allow:true,review_token:pending.review_token}),404);
  const cleared=await response<McpSettings>(await save(next,[]),200);
  await response(await f.request(f.viewer,inspect),404);
  await response(await save(cleared,current.registrationOrigins),200);
  await response(await f.request(f.viewer,inspect),200);
  assert.equal((await call()).status,401);
  assert.equal((await active()).rowCount,0);
});

test('loopback defaults accept both IP literals and localhost, and an administrator can withdraw them',async t=>{
  const f=await issueFixture(t);
  const register=(host:string)=>fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({redirect_uris:['http://'+host+':39123/callback'],token_endpoint_auth_method:'none'})});
  await response(await register('[::1]'),201);
  await response(await register('127.0.0.1'),201);
  await response(await register('localhost'),201);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/mcp';
  const current=await response<McpSettings>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PUT',{...current,registrationOrigins:['http://127.0.0.1:*']}),200);
  await response(await register('127.0.0.1'),201);
  assert.deepEqual(await response(await register('localhost'),400),{error:'invalid_redirect_uri'});
  await response(await register('[::1]'),400);
});

test('approval retains the grant but use requires a currently trusted anonymous client',async t=>{
  const f=await oauthFixture(t,false,'https://claude.ai');
  await f.db.pool.query(`UPDATE oauth_clients SET distributed=false,owner_id=NULL,dynamic_registration=true,
    approved=true,scopes='{read,offline_access}' WHERE id=$1`,[f.clientId]);
  const params={...f.params,scope:'read offline_access',resource:'http://taskcup.test/mcp'};
  const inspect='/oauth/consent?'+new URLSearchParams(params);
  const {review_token}=await response<{review_token:string}>(await f.request(f.member,inspect),200);
  const {url}=await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',{...params,allow:true,review_token}),200);
  const pair=await response<Tokens>(await f.exchange(new URL(url).searchParams.get('code')!,{resource:params.resource}),200);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/mcp';
  const current=await response<McpSettings>(await f.request(f.admin,path),200);
  const blocked=await response<McpSettings>(await f.request(f.admin,path,'PUT',{...current,registrationOrigins:[]}),200);
  assert.equal((await f.db.pool.query('SELECT FROM oauth_grants WHERE client_id=$1 AND revoked_at IS NULL',[f.clientId])).rowCount,1);
  await response(await f.request(f.viewer,inspect),404);
  const method='server/discover',version='2026-07-28';
  const discover=()=>fetch(new URL('/mcp',f.base),{method:'POST',headers:{authorization:'Bearer '+pair.access_token,
    'content-type':'application/json',accept:'application/json, text/event-stream','mcp-method':method,'mcp-protocol-version':version},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{_meta:{'io.modelcontextprotocol/protocolVersion':version,
      'io.modelcontextprotocol/clientCapabilities':{}}}})});
  assert.equal((await discover()).status,403);
  assert.equal((await f.introspect(pair.refresh_token)).active,false);
  const refresh=()=>f.form('token',{grant_type:'refresh_token',refresh_token:pair.refresh_token});
  await response(await refresh(),400);
  await response(await f.request(f.admin,path,'PUT',{...current,version:blocked.version}),200);
  await response(await f.request(f.viewer,inspect),200);
  assert.equal((await discover()).status,200);
  await response(await refresh(),200);
});

test('restoring an origin on upgrade retires grants left active by the previous release',async t=>{
  const f=await issueFixture(t);
  const {rows:[app]}=await f.db.pool.query<{id:string}>(`INSERT INTO oauth_clients
    (dynamic_registration,name,redirect_uris,domains,scopes,auth_method) VALUES
    (true,'Склад',ARRAY['https://client.example.test/cb'],ARRAY['client.example.test'],ARRAY['read'],'none') RETURNING id`);
  await f.db.pool.query(`INSERT INTO oauth_grants(client_id,user_id,scopes,resource)
    VALUES($1,$2,'{read}','http://taskcup.test/mcp')`,[app!.id,f.member.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const current=await response<McpSettings>(await f.request(f.admin,'/admin/mcp'),200);
  await response(await f.request(f.admin,'/admin/mcp','PUT',{...current,registrationOrigins:['https://client.example.test']}),200);
  const grant=await f.db.pool.query('SELECT revoked_at FROM oauth_grants WHERE client_id=$1',[app!.id]);
  assert.ok(grant.rows[0].revoked_at);
});
