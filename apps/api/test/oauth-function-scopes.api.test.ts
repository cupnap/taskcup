import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {oauthApiScopes,projectFunctionScopes} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {currentQueuedActor} from '../src/core/queued-actor';
import {OAuthWebhookRenewal} from '../src/modules/webhooks/oauth-lease';
import {WebhookSubscriptions} from '../src/modules/webhooks';
import {delegated} from './fixtures/oauth';
import {mcpRpc} from './fixtures/mcp-rpc';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

const redirect_uri='http://127.0.0.1:4019/callback';
const mcp='http://taskcup.test/mcp';
type Tokens={access_token:string;refresh_token?:string;scope:string};
type Review={scopes:string[];unverified:boolean;review_token:string};

async function setup(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const verifier=randomBytes(32).toString('base64url');
  async function client(scope:string,approved=true) {
    const app=await response<{client_id:string}>(await fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({redirect_uris:[redirect_uri],token_endpoint_auth_method:'none',client_name:'Помощник выпусков',scope,
        grant_types:scope.includes('offline_access')?['authorization_code','refresh_token']:['authorization_code']})}),201);
    if (approved) await response(await f.request(f.admin,'/admin/oauth/clients/'+app.client_id,'PATCH',{approved}),200);
    return connection(app.client_id);
  }
  function connection(client_id:string,resource=mcp) {
    const params=(scope:string)=>({client_id,redirect_uri,scope,resource,response_type:'code',code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    const inspect=(user:IssueTestUser,scope:string)=>f.request(user,'/oauth/consent?'+new URLSearchParams(params(scope)));
    async function decide(user:IssueTestUser,scope:string,scopes?:unknown) {
      const {review_token}=await response<Review>(await inspect(user,scope),200);
      const body={...params(scope),review_token};
      return scopes===undefined?f.request(user,'/oauth/consent','POST',{...body,allow:true})
        :f.request(user,'/oauth/consent/narrowed','POST',{...body,scopes});
    }
    const token=(body:Record<string,string>)=>fetch(f.base+'/oauth/token',{method:'POST',body:new URLSearchParams({client_id,resource,...body})});
    const code=(url:string)=>token({grant_type:'authorization_code',code_verifier:verifier,redirect_uri,code:new URL(url).searchParams.get('code')!});
    const exchange=async(url:string)=>response<Tokens>(await code(url),200);
    const authorize=async(user:IssueTestUser,scope:string)=>(await fetch(f.base+'/oauth/authorize?'+new URLSearchParams({...params(scope),prompt:'none'}),
      {headers:{cookie:user.cookie},redirect:'manual'})).headers.get('location')!;
    return {
      client_id,params,inspect,decide,token,code,
      grant:async(user:IssueTestUser,scope:string,scopes?:string[])=>
        exchange((await response<{url:string}>(await decide(user,scope,scopes),200)).url),
      refresh:(refresh_token:string,scope?:string)=>token({grant_type:'refresh_token',refresh_token,...(scope && {scope})}),
      authorize,
      async silent(user:IssueTestUser,scope:string) {
        const result=new URL(await authorize(user,scope));
        return result.searchParams.get('error') ?? (await exchange(result.href)).scope;
      },
    };
  }
  return {...f,client,connection};
}

const administration='read project:admin offline_access';
const kept=['read','project:releases','offline_access'];

test('a person narrows an administrative request to releases and neither refresh nor silent authorization restores it',async t=>{
  const f=await setup(t);
  await f.db.pool.query("UPDATE mcp_settings SET groups='{read,search,write,delete,manage}'");
  const app=await f.client(administration);
  assert.deepEqual((await response<Review>(await app.inspect(f.admin,administration),200)).scopes,administration.split(' '));
  const pair=await app.grant(f.admin,administration,kept);
  assert.equal(pair.scope,kept.join(' '));
  const projectId=f.main.id;
  async function onlyReleases(access:string,name:string) {
    const rpc=mcpRpc(f.base,access);
    const {id:versionId}=await rpc.result<{id:string}>('createVersion',{projectId,fields:{name}});
    assert.equal((await rpc.result<{name:string}>('updateVersion',{projectId,versionId,fields:{name:name+' 2'}})).name,name+' 2');
    for (const [tool,fields] of [['createComponent',{name:'Погрузчик'}],['createBoard',{name:'Смена',kind:'kanban'}],
      ['updateProject',{name:'Чужое название'}]] as const)
      assert.equal((await rpc.call(tool,{projectId,fields})).status,403,tool);
  }
  await onlyReleases(pair.access_token,'Поставка');
  assert.deepEqual(await response(await app.refresh(pair.refresh_token!,'read project:admin'),400),{error:'invalid_scope'});
  const refreshed=await response<Tokens>(await app.refresh(pair.refresh_token!),200);
  assert.equal(refreshed.scope,kept.join(' '));
  await onlyReleases(refreshed.access_token,'Обновление');
  for (const scope of ['read project:admin','project:components']) assert.equal(await app.silent(f.admin,scope),'consent_required');
  assert.equal(await app.silent(f.admin,'read project:releases'),'read project:releases');
});

test('consent rejects scopes that the person was not asked for',async t=>{
  const f=await setup(t);
  const app=await f.client('read write project:admin system:admin offline_access');
  const requested='read project:releases offline_access';
  for (const scopes of [[],['offline_access'],['read','read'],['read','write'],['read','project:admin'],['read','project:boards'],
    ['read','system:admin'],['read','unknown'],'read'])
    assert.equal((await app.decide(f.member,requested,scopes)).status,400,JSON.stringify(scopes));
  assert.equal((await f.db.pool.query('SELECT FROM oauth_grants')).rowCount,0);
  assert.equal((await app.grant(f.member,requested,['project:releases'])).scope,'project:releases');
  const plain=await f.client('read write offline_access');
  assert.equal((await plain.inspect(f.member,'read project:releases')).status,400);
  assert.equal((await plain.decide(f.member,'read write',['read','project:releases'])).status,400);
});

test('a narrowed decision is never accepted as consent to the whole request',async t=>{
  const f=await setup(t);
  const app=await f.client(administration);
  const {review_token}=await response<Review>(await app.inspect(f.member,administration),200);
  const params=app.params(administration);
  await response(await f.request(f.member,'/oauth/consent','POST',{...params,review_token,allow:true,scopes:kept}),400);
  await response(await f.request(f.member,'/oauth/consent/narrowed','POST',{...params,review_token}),400);
  await response(await f.request(f.member,'/oauth/consent/narrowed','POST',{...params,review_token,scopes:kept,allow:false}),400);
  assert.equal((await f.db.pool.query('SELECT FROM oauth_grants')).rowCount,0);
  await response(await f.request(f.member,'/oauth/consent/narrowed','POST',{...params,review_token,scopes:kept}),200);
});

test('a connection closed by narrowing stays closed after a later full consent',async t=>{
  const f=await setup(t);
  const app=await f.client(administration);
  const live=async(access:string)=>(await mcpRpc(f.base,access).call('getProject',{projectId:f.main.id})).status;
  const before=await app.grant(f.member,administration),reader=await app.grant(f.member,'read');
  const pending=(await response<{url:string}>(await app.decide(f.member,administration),200)).url;
  await app.grant(f.member,administration,kept);
  const later=await app.grant(f.member,administration);
  assert.equal(await live(before.access_token),401);
  assert.deepEqual(await response(await app.refresh(before.refresh_token!),400),{error:'invalid_grant'});
  assert.deepEqual(await response(await app.code(pending),400),{error:'invalid_grant'});
  for (const pair of [later,reader]) assert.equal(await live(pair.access_token),200);
});

test('refreshing while the person narrows leaves no working administrative connection',async t=>{
  const f=await setup(t);
  const app=await f.client(administration);
  for (let round=0;round<5;round++) {
    const before=await app.grant(f.member,administration);
    const [refreshed,narrowed]=await Promise.all([app.refresh(before.refresh_token!),app.decide(f.member,administration,kept)]);
    assert.equal(narrowed.status,200);
    assert.ok([200,400].includes(refreshed.status),String(refreshed.status));
    await app.grant(f.member,administration);
    const next=refreshed.status===200?(await refreshed.json() as Tokens).refresh_token!:before.refresh_token!;
    assert.equal((await app.refresh(next)).status,400);
  }
});

test('a silent authorization during narrowing does not come back to life after a later full consent',async t=>{
  const f=await setup(t);
  const app=await f.client(administration);
  const scope='read project:admin';
  for (let round=0;round<10;round++) {
    await app.grant(f.member,scope);
    const {review_token}=await response<Review>(await app.inspect(f.member,scope),200);
    const [narrowed,...silent]=await Promise.all([
      f.request(f.member,'/oauth/consent/narrowed','POST',{...app.params(scope),review_token,scopes:['read','project:releases']}),
      ...Array.from({length:4},()=>app.authorize(f.member,scope))]);
    assert.equal(narrowed.status,200);
    await app.grant(f.member,scope);
    // An authorization that starts after narrowing gets no code, so every code issued here predates it.
    for (const url of silent.filter(url=>new URL(url).searchParams.has('code')))
      assert.deepEqual(await response(await app.code(url),400),{error:'invalid_grant'});
  }
});

test('system administration is checked for the scopes that remain',async t=>{
  const f=await setup(t);
  const app=await f.client('read system:admin');
  assert.equal((await app.decide(f.member,'read system:admin')).status,400);
  assert.equal((await app.grant(f.member,'read system:admin',['read'])).scope,'read');
});

test('an unapproved client receives no feature scope',async t=>{
  const f=await setup(t);
  const app=await f.client('read project:admin project:releases offline_access',false);
  const review=await response<Review>(await app.inspect(f.member,'read project:releases project:admin'),200);
  assert.equal(review.unverified,true);
  assert.deepEqual(review.scopes,['read']);
  assert.equal((await app.inspect(f.member,'project:releases')).status,400);
  assert.equal((await app.decide(f.member,'read project:admin',['read','project:releases'])).status,400);
  assert.equal((await app.grant(f.member,'read project:releases')).scope,'read');
});

test('narrowing closes earlier connections with the removed scope and leaves other consents alone',async t=>{
  const f=await setup(t);
  const app=await f.client(administration),other=await f.client(administration);
  const api=f.connection(app.client_id,'http://taskcup.test/api');
  const live=async(access:string)=>(await mcpRpc(f.base,access).call('getProject',{projectId:f.main.id})).status;
  // The API resource needs an owned client, so its consent is stored directly.
  await f.db.pool.query("INSERT INTO oauth_grants(client_id,user_id,scopes,resource) VALUES($1,$2,$3,'http://taskcup.test/api')",
    [app.client_id,f.member.id,administration.split(' ')]);
  const before=await app.grant(f.member,administration);
  const reader=await app.grant(f.member,'read');
  const sameUser=await other.grant(f.member,administration);
  const sameApp=await app.grant(f.viewer,administration);
  assert.equal(await live(before.access_token),200);
  await app.grant(f.member,administration,kept);
  assert.equal(await live(before.access_token),401);
  assert.deepEqual(await response(await app.refresh(before.refresh_token!),400),{error:'invalid_grant'});
  for (const pair of [reader,sameUser,sameApp]) assert.equal(await live(pair.access_token),200);
  const scopes=async(client:string,user:string,resource:string)=>(await f.db.pool.query<{scopes:string[]}>(
    'SELECT scopes FROM oauth_grants WHERE client_id=$1 AND user_id=$2 AND resource=$3 AND revoked_at IS NULL',[client,user,resource])).rows[0]!.scopes.sort();
  const complete=administration.split(' ').sort();
  assert.deepEqual(await scopes(app.client_id,f.member.id,mcp),[...kept].sort());
  assert.deepEqual(await scopes(api.client_id,f.member.id,'http://taskcup.test/api'),complete);
  assert.deepEqual(await scopes(other.client_id,f.member.id,mcp),complete);
  assert.deepEqual(await scopes(app.client_id,f.viewer.id,mcp),complete);
});

test('a removed feature leaves the stored consent together with the administration that includes it',async t=>{
  const f=await setup(t);
  const app=await f.client(administration);
  const boards=await app.grant(f.admin,'read project:boards');
  await app.grant(f.admin,administration);
  // Accepting project:admin removes no feature granted earlier.
  assert.equal(await app.silent(f.admin,'read project:boards'),'read project:boards');
  await app.grant(f.admin,'read project:releases project:boards',['read','project:releases']);
  for (const scope of ['read project:boards','read project:admin']) assert.equal(await app.silent(f.admin,scope),'consent_required');
  assert.equal((await mcpRpc(f.base,boards.access_token).call('getProject',{projectId:f.main.id})).status,401);
  assert.equal(await app.silent(f.admin,'read project:releases'),'read project:releases');
});

test('an administrative service client requests one feature and never a wider scope',async t=>{
  const f=await setup(t);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Робот выпусков','robot@example.test',true) RETURNING id");
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,account!.id]);
  async function machine(scopes:string[]) {
    const id=randomUUID(),secret=randomBytes(32).toString('base64url');
    await f.db.pool.query(`INSERT INTO oauth_clients(id,owner_id,name,redirect_uris,domains,scopes,auth_method,secret_hash,service_account_id)
      VALUES($1,$2,'Конвейер','{}','{}',$3,'client_secret_post',$4,$5)`,[id,f.admin.id,scopes,tokenHash(secret),account!.id]);
    const request=(path:string,body:Record<string,string>)=>fetch(f.base+'/oauth/'+path,{method:'POST',
      body:new URLSearchParams({client_id:id,client_secret:secret,...body})});
    return {request,token:(scope:string)=>request('token',{grant_type:'client_credentials',scope})};
  }
  const app=await machine(['read','project:admin']);
  const {access_token,scope}=await response<Tokens>(await app.token('project:releases'),200);
  assert.equal(scope,'project:releases');
  const call=(path:string,body:unknown)=>fetch(f.base+'/projects/'+f.main.id+path,{method:'POST',
    headers:{authorization:'Bearer '+access_token,'content-type':'application/json'},body:JSON.stringify(body)});
  await response(await call('/versions',{name:'Ночная поставка'}),201);
  await response(await call('/components',{name:'Погрузчик'}),403);
  const state=await response<{active:boolean;scope:string}>(await app.request('introspect',{token:access_token}),200);
  assert.deepEqual([state.active,state.scope],[true,'project:releases']);
  assert.deepEqual(await response(await app.token('write'),400),{error:'invalid_scope'});
  assert.deepEqual(await response(await (await machine(['read','write'])).token('project:releases'),400),{error:'invalid_scope'});
});

test('the live grant view extends exactly the clients that may administer projects',async t=>{
  const f=await setup(t);
  const live=async(client:string[],grant:string[])=>{
    const {rows:[row]}=await f.db.pool.query<{id:string}>(`WITH app AS (
      INSERT INTO oauth_clients(owner_id,name,redirect_uris,domains,scopes,auth_method) VALUES($1,'Проверка',$2,'{127.0.0.1}',$3,'none') RETURNING id
    ) INSERT INTO oauth_grants(client_id,user_id,scopes) SELECT id,$1,$4 FROM app RETURNING id`,[f.member.id,[redirect_uri],client,grant]);
    return !!(await f.db.pool.query('SELECT FROM oauth_live_grants WHERE id=$1',[row!.id])).rowCount;
  };
  for (const scope of projectFunctionScopes) {
    assert.equal(await live(['project:admin'],[scope]),true,scope);
    assert.equal(await live(['read','write','system:admin'],[scope]),false,scope);
    assert.equal(await live([scope],['project:admin']),false,scope);
  }
  assert.equal(await live(['project:admin'],['read']),false);
  assert.equal(await live(['project:admin'],['system:admin','project:releases']),false);
});

test('background work and webhooks accept every API scope of a delegated token',async t=>{
  const f=await setup(t);
  for (const scope of oauthApiScopes) {
    const token=await delegated(f,f.admin,[scope,'manage:webhook'],'https://hooks.example.test');
    const {rows:[access]}=await f.db.pool.query<{id:string}>('SELECT id FROM oauth_live_access WHERE grant_id=$1',[token.grant_id]);
    const actor=await currentQueuedActor(f.db.pool,f.admin.id,f.main.id,
      {sessionId:null,tokenId:access!.id,delegated:true,scopedProjects:null});
    assert.deepEqual(actor?.token?.scopes,[scope]);
    const hook=await response<{id:string}>(await token.request('/oauth/projects/'+f.main.id+'/webhooks','POST',
      {url:'https://hooks.example.test/'+scope.replace(':','-'),events:['issue.created'],autoRenew:true}),201);
    await f.db.pool.query("UPDATE webhook_subscriptions SET oauth_expires_at=now()+interval '1 hour' WHERE id=$1",[hook.id]);
    await f.app.get(OAuthWebhookRenewal).purge();
    assert.equal((await f.db.pool.query("SELECT FROM webhook_subscriptions WHERE id=$1 AND oauth_expires_at>now()+interval '29 days'",[hook.id])).rowCount,1,scope);
    const delivery=await f.app.get(WebhookSubscriptions).resolveDeliveryActor(f.db.pool,f.main.id,f.admin.id,f.admin.id,hook.id);
    assert.equal(delivery.actor?.id,f.admin.id,scope);
  }
});
