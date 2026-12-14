import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {migrate} from '../src/migrate';
import {issueFixture,response} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;
const redirect_uri='http://127.0.0.1:4019/callback';
const resource='http://taskcup.test/mcp';

function register(f:Fixture,metadata:Record<string,unknown>){
  return fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({redirect_uris:[redirect_uri],token_endpoint_auth_method:'none',...metadata})});
}

test('anonymous names must be visible text before trimming; the client cannot manage its registration',async t=>{
  const f=await issueFixture(t);
  const client_name='Taskcup — официальное приложение';
  const app=await response<{client_id:string;client_name:string}>(await register(f,{client_name,
    logo_uri:'https://example.test/logo',tos_uri:'https://example.test/tos'}),201);
  assert.equal(app.client_name,client_name);
  for(const key of ['logo_uri','tos_uri','registration_access_token','registration_client_uri']) assert.ok(!(key in app));
  for(const method of ['GET','PATCH','PUT','DELETE'])
    assert.equal((await fetch(f.base+'/oauth/register/'+app.client_id,{method})).status,404);
  await response(await f.request(f.member,'/oauth/clients/'+app.client_id,'PATCH',{name:'Другое имя'}),404);
  for(const name of ['Склад\u202e24','Склад\u200b24','\tСклад','Склад\ufeff','Склад\u034f','Склад\u202924','Склад\ud800'])
    assert.deepEqual(await response(await register(f,{client_name:name}),400),{error:'invalid_client_metadata'});
  assert.equal((await f.db.pool.query('SELECT FROM oauth_clients WHERE owner_id IS NULL')).rowCount,1);
});

test('anonymous consent and tokens contain only permitted scopes until an administrator approves the client',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const scope='read project:admin system:admin offline_access';
  const app=await response<{client_id:string;scope:string}>(await register(f,{scope,grant_types:['authorization_code','refresh_token']}),201);
  assert.equal(app.scope,'read offline_access');
  assert.deepEqual(await response(await register(f,{scope:'system:admin'}),400),{error:'invalid_client_metadata'});
  const verifier=randomBytes(32).toString('base64url');
  const params={client_id:app.client_id,redirect_uri,scope,resource,response_type:'code',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const inspect=(requested=scope)=>f.request(f.admin,'/oauth/consent?'+new URLSearchParams({...params,scope:requested}));
  type Review={anonymousRegistration:boolean;unverified:boolean;scopes:string[];review_token:string};
  const consent=(review_token:string)=>f.request(f.admin,'/oauth/consent','POST',{...params,allow:true,review_token});
  const exchange=(body:Record<string,string>)=>fetch(f.base+'/oauth/token',{method:'POST',
    body:new URLSearchParams({client_id:app.client_id,resource,...body})});
  const review=await response<Review>(await inspect(),200);
  assert.deepEqual(review.scopes,['read','offline_access']);
  assert.equal(review.anonymousRegistration,true);
  assert.equal(review.unverified,true);
  await response(await inspect('project:admin system:admin'),400);
  await response(await inspect('read unknown'),400);
  const start=(scope:string,prompt:string)=>fetch(f.base+'/oauth/authorize?'+new URLSearchParams({...params,scope,prompt}),
    {headers:{cookie:f.admin.cookie},redirect:'manual'});
  const invalid=await start('system:admin','consent');
  assert.equal(invalid.status,303);
  assert.equal(new URL(invalid.headers.get('location')!).searchParams.get('error'),'invalid_scope');
  const {url}=await response<{url:string}>(await consent(review.review_token),200);
  const code=new URL(url).searchParams.get('code')!;
  const pair=await response<{scope:string;refresh_token:string}>(await exchange({grant_type:'authorization_code',code_verifier:verifier,redirect_uri,code}),200);
  assert.equal(pair.scope,'read offline_access');
  assert.deepEqual(await response(await exchange({grant_type:'refresh_token',refresh_token:pair.refresh_token,scope:'system:admin'}),400),{error:'invalid_scope'});
  const refreshed=await response<{scope:string}>(await exchange({grant_type:'refresh_token',refresh_token:pair.refresh_token}),200);
  assert.equal(refreshed.scope,pair.scope);
  const silent=await start('read system:admin','none');
  assert.equal(silent.status,303);
  const silentCode=new URL(silent.headers.get('location')!).searchParams.get('code')!;
  assert.equal((await response<{scope:string}>(await exchange({grant_type:'authorization_code',code:silentCode,
    code_verifier:verifier,redirect_uri}),200)).scope,'read');
  const reviewClient=(approved:boolean)=>f.request(f.admin,'/admin/oauth/clients/'+app.client_id,'PATCH',{approved});
  const pending=await response<Review>(await inspect(),200);
  await response(await reviewClient(true),200);
  await response(await consent(pending.review_token),409);
  const approved=await response<Review>(await inspect(),200);
  assert.equal(approved.unverified,false);
  assert.equal(approved.anonymousRegistration,true);
  assert.deepEqual(approved.scopes,scope.split(' '));
  const approvedUrl=await response<{url:string}>(await consent(approved.review_token),200);
  const approvedPair=await response<{scope:string;refresh_token:string}>(await exchange({grant_type:'authorization_code',
    code:new URL(approvedUrl.url).searchParams.get('code')!,code_verifier:verifier,redirect_uri}),200);
  assert.equal(approvedPair.scope,scope);
  const beforeWithdrawal=await response<Review>(await inspect(),200);
  await response(await reviewClient(false),200);
  await response(await consent(beforeWithdrawal.review_token),409);
  assert.deepEqual(await response(await exchange({grant_type:'refresh_token',refresh_token:approvedPair.refresh_token}),400),{error:'invalid_grant'});
});

test('upgrade withdraws legacy administrative grants only for unapproved ownerless clients',async t=>{
  const f=await issueFixture(t);
  const ids:string[]=[];
  for (const [owner,approved,scopes] of [[null,false,['read','system:admin']],[null,false,['project:admin']],
    [null,false,['read']],[null,true,['system:admin']],[f.member.id,false,['project:admin']]] as const){
    const {rows:[app]}=await f.db.pool.query<{id:string}>(`INSERT INTO oauth_clients(owner_id,dynamic_registration,approved,name,
      scopes,redirect_uris,domains,auth_method) VALUES($1,true,$2,'Диспетчер',$3,$4,'{127.0.0.1}','none') RETURNING id`,
      [owner,approved,scopes,[redirect_uri]]);
    const {rows:[grant]}=await f.db.pool.query<{id:string}>(`INSERT INTO oauth_grants(client_id,user_id,scopes,resource)
      VALUES($1,$2,$3,$4) RETURNING id`,[app!.id,f.member.id,scopes,resource]);
    ids.push(grant!.id);
  }
  await f.db.pool.query("DELETE FROM taskcup_migrations WHERE name='2356_mcp_anonymous_grants.sql'");
  await migrate(f.db.pool, undefined, {maintenance: true});
  const active=await f.db.pool.query<{id:string}>('SELECT id FROM oauth_grants WHERE id=ANY($1) AND revoked_at IS NULL',[ids]);
  assert.deepEqual(active.rows.map(row=>row.id).sort(),ids.slice(2).sort());
});
