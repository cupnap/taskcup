import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {oauthFixture,type Tokens} from './fixtures/oauth';

const draft = {name:'Сверка графика отгрузки',redirectUris:['https://client.example.test/обмен?team=москва'],
  clientUri:'https://client.example.test',scopes:['read','offline_access'],authMethod:'client_secret_basic'};
type App = {id:string; name:string; secret?:string; approved:boolean; secretConfigured:boolean; grants:number; issuedTokens:number};
type Page<T> = {items:T[];nextCursor:string|null};
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function promote(f:Fixture) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
}

test('developer console restricts clients to their owner, paginates, rotates one-time credentials and records audit', async t=>{
  const f = await issueFixture(t);
  const path = '/oauth/clients';
  const app = await response<App>(await f.request(f.member,path,'POST',draft),201);
  assert.ok(app.secret);
  assert.equal(app.secretConfigured,true);
  const publicClient = await response<App>(await f.request(f.member,path,'POST',{...draft,authMethod:'none'}),201);
  assert.equal(publicClient.secretConfigured,false);
  assert.equal(publicClient.secret,undefined);
  const page = await response<Page<App>>(await f.request(f.member,path+'?limit=1'),200);
  assert.ok(page.nextCursor);
  const second = await response<Page<App>>(await f.request(f.member,path+'?limit=1&cursor='+page.nextCursor),200);
  assert.equal(second.nextCursor,null);
  assert.deepEqual(new Set([page.items[0]?.id,second.items[0]?.id]),new Set([app.id,publicClient.id]));
  assert.equal(page.items[0]?.secret,undefined);
  assert.equal((await response<Page<App>>(await f.request(f.viewer,path),200)).items.length,0);
  const denied = (id:string)=>f.request(f.viewer,path+'/'+id,'PATCH',{name:'Чужое приложение'});
  assert.deepEqual(await response(await denied(app.id),404),await response(await denied(randomUUID()),404));
  const rotated = await response<App>(await f.request(f.member,path+'/'+app.id+'/rotate','POST',{}),201);
  assert.ok(rotated.secret && rotated.secret!==app.secret);
  const publicRotation = await f.request(f.member,path+'/'+publicClient.id+'/rotate','POST',{});
  assert.equal(publicRotation.status,409);
  const stored = await f.db.pool.query('SELECT secret_hash FROM oauth_clients WHERE id=$1',[app.id]);
  assert.match(stored.rows[0].secret_hash,/^[a-f0-9]{64}$/);
  const audit = (await f.db.pool.query("SELECT * FROM audit_entries WHERE action='oauth.self' AND object_id=$1",[app.id])).rows;
  assert.equal(audit.length,2);
  assert.ok(!JSON.stringify(audit).includes(app.secret));
  const emitted = await f.db.pool.query("SELECT payload FROM outbox_events WHERE type='oauth.client.changed' AND payload->>'clientId'=$1",[app.id]);
  assert.deepEqual(emitted.rows.map(row=>row.payload),[{clientId:app.id},{clientId:app.id}]);
  await response(await f.request(f.member,path+'/'+app.id,'DELETE'),204);
  await response(await f.request(f.member,path+'/'+app.id,'DELETE'),404);
});

test('consent administration controls domains, approval, connected applications and live grants', async t=>{
  const f = await issueFixture(t);
  await promote(f);
  const policy = '/admin/oauth/policy';
  const setup = {allowedDomains:['CLIENT.EXAMPLE.TEST'],approvalRequired:true};
  await response(await f.request(f.member,policy,'PUT',setup),403);
  assert.deepEqual(await response(await f.request(f.admin,policy,'PUT',setup),200),{...setup,allowedDomains:['client.example.test']});
  await response(await f.request(f.member,'/oauth/clients','POST',{...draft,clientUri:'https://other.test'}),400);
  const app = await response<App>(await f.request(f.member,'/oauth/clients','POST',{...draft,distributed:true}),201);
  await response(await f.request(f.member,'/admin/oauth/clients/'+app.id,'PATCH',{approved:true}),403);
  assert.equal((await response<App>(await f.request(f.admin,'/admin/oauth/clients/'+app.id,'PATCH',{approved:true}),200)).approved,true);
  const consent = async(user:string)=>(await f.db.pool.query<{id:string}>(
    "INSERT INTO oauth_grants(client_id,user_id,scopes) VALUES($1,$2,'{read}') RETURNING id",[app.id,user])).rows[0]!.id;
  const mine = await consent(f.member.id);
  const other = await consent(f.viewer.id);
  const grants = '/profile/oauth/grants';
  assert.deepEqual((await response<Page<{id:string}>>(await f.request(f.member,grants),200)).items.map(x=>x.id),[mine]);
  await response(await f.request(f.viewer,grants+'/'+mine,'DELETE'),404);
  const family = (await f.db.pool.query<{id:string}>("INSERT INTO oauth_families(grant_id,scopes) VALUES($1,'{read}') RETURNING id",[mine])).rows[0]!;
  await f.db.pool.query("INSERT INTO oauth_access_tokens(token_hash,family_id,scopes) VALUES(repeat('d',64),$1,'{read}')",[family.id]);
  await f.db.pool.query('DELETE FROM oauth_access_tokens WHERE family_id=$1',[family.id]);
  const metrics=(await response<Page<App>>(await f.request(f.member,'/oauth/clients'),200)).items[0]!;
  assert.equal(metrics.grants,2);
  assert.equal(metrics.issuedTokens,1);
  await response(await f.request(f.member,grants+'/'+mine,'DELETE'),204);
  await response(await f.request(f.admin,'/admin/oauth/grants/'+other,'DELETE'),204);
  const last = await consent(f.viewer.id);
  await response(await f.request(f.admin,policy,'PUT',{...setup,allowedDomains:['elsewhere.test']}),200);
  assert.equal((await f.db.pool.query('SELECT FROM oauth_live_grants WHERE id=$1',[last])).rowCount,0);
  await response(await f.request(f.admin,policy,'PUT',setup),200);
  assert.equal((await f.db.pool.query('SELECT FROM oauth_live_grants WHERE id=$1',[last])).rowCount,0);
  const changed = await response<App>(await f.request(f.member,'/oauth/clients/'+app.id,'PATCH',{scopes:['read','write']}),200);
  assert.equal(changed.approved,false);
  assert.equal((await response<Page<App>>(await f.request(f.admin,'/admin/oauth/clients?q=отгрузки'),200)).items[0]?.id,app.id);
});

test('service clients require a live administrator, a real active service account and compatible scopes',async t=>{
  const f = await issueFixture(t);
  await promote(f);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот сборки'}),201);
  const path = '/oauth/clients';
  const botApp = {...draft,serviceAccountId:bot.id,redirectUris:[],scopes:['read','write']};
  await response(await f.request(f.member,path,'POST',botApp),403);
  await response(await f.request(f.admin,path,'POST',{...botApp,serviceAccountId:f.member.id}),404);
  await response(await f.request(f.admin,path,'POST',{...botApp,serviceAccountId:randomUUID()}),404);
  await response(await f.request(f.admin,path,'POST',{...botApp,authMethod:'none'}),400);
  await response(await f.request(f.admin,path,'POST',{...botApp,scopes:['openid']}),400);
  const app = await response<App>(await f.request(f.admin,path,'POST',botApp),201);
  assert.ok(app.secret);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,path+'/'+app.id+'/rotate','POST',{}),403);
  await response(await f.request(f.member,path+'/not-a-uuid','PATCH',{name:'Тест'}),400);
  for (const url of ['https://ok.test/ok#','https://user@ok.test/path','http://remote.test/','https://*.ok.test/path','https://ok.test/\u0000']) {
    await response(await f.request(f.member,path,'POST',{...draft,redirectUris:[url]}),400);
  }
});

test('RFC 7591 §3 (https://www.rfc-editor.org/rfc/rfc7591.html) accepts protected registration and returns wire errors',async t=>{
  const f = await issueFixture(t);
  const token = async(scope:string)=>(await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Регистрация',scopes:[scope]}),201)).secret;
  const read = await token('read');
  const write = await token('write');
  const body = {client_name:'Партнёр',redirect_uris:['https://client.example.test/cb'],grant_types:['authorization_code'],
    response_types:['code'],scope:'read',token_endpoint_auth_method:'client_secret_post',unknown_metadata:true};
  const register = (key:string,input:unknown)=>fetch(f.base+'/oauth/register',{method:'POST',headers:{
    authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(input)});
  await response(await register(read,body),403);
  const registered = await response<{client_id:string;client_secret:string;client_secret_expires_at:number;grant_types:string[];
    redirect_uris:string[];response_types:string[];unknown_metadata?:boolean}>(await register(write,body),201);
  assert.ok(registered.client_id && registered.client_secret);
  assert.equal(registered.client_secret_expires_at,0);
  assert.equal(registered.unknown_metadata,undefined);
  assert.deepEqual(registered.redirect_uris,body.redirect_uris);
  assert.deepEqual(registered.grant_types,body.grant_types);
  assert.deepEqual(registered.response_types,body.response_types);
  assert.deepEqual(await response(await register(write,{...body,redirect_uris:['bad']}),400),{error:'invalid_redirect_uri'});
  assert.deepEqual(await response(await register(write,{...body,scope:'unknown'}),400),{error:'invalid_client_metadata'});
  await response(await f.request(f.member,'/oauth/register','POST',body),403);
});

test('administrator revokes an OAuth connector and its access and refresh tokens in one action',async t=>{
  const f=await oauthFixture(t);
  await promote(f);
  const tokens=await response<Tokens>(await f.exchange(await f.code()),200);
  const queuedCode=await f.code();
  const search=()=>fetch(f.base+'/projects',{headers:{authorization:'Bearer '+tokens.access_token}});
  assert.equal((await search()).status,200);

  const route='/admin/oauth/clients/'+f.clientId;
  const revoke=(path:string,user=f.admin,body:object={expectedEnabled:true})=>
    f.request(user,path+'/revoke-access','POST',body);
  await response(await revoke(route,f.member),403);
  await response(await revoke('/admin/oauth/clients/invalid'),400);
  await response(await revoke(route,f.admin,{expectedEnabled:'true'}),400);
  await response(await revoke('/admin/oauth/clients/'+randomUUID()),404);
  await response(await revoke(route,f.admin,{expectedEnabled:false}),409);
  const revoked=await response<App&{enabled:boolean}>(await revoke(route),200);
  assert.equal(revoked.enabled,false);
  assert.equal(revoked.grants,0);
  assert.equal(revoked.secret,undefined);
  assert.equal((await search()).status,401);
  assert.equal((await f.introspect(tokens.access_token)).active,false);
  assert.equal((await f.form('token',{grant_type:'refresh_token',refresh_token:tokens.refresh_token})).status,400);
  assert.equal((await f.exchange(queuedCode)).status,400);
  await response(await revoke(route),409);

  await response(await f.request(f.admin,route,'PATCH',{enabled:true}),200);
  assert.equal((await search()).status,401);
  assert.equal((await f.form('token',{grant_type:'refresh_token',refresh_token:tokens.refresh_token})).status,400);
  const reconnect=await response<Tokens>(await f.exchange(await f.code()),200);
  assert.ok(reconnect.access_token);
  const audited=await f.db.pool.query(`SELECT * FROM audit_entries WHERE action='oauth.manage' AND object_id=$1
    AND route LIKE '%/revoke-access'`,[f.clientId]);
  assert.ok(audited.rowCount);
  assert.ok(!JSON.stringify(audited.rows).includes(tokens.access_token));
});
