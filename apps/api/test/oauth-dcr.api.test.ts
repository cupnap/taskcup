import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;
const metadata={
  client_name:'Планирование поставок',redirect_uris:['http://localhost:33418/callback'],
  grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none',
};

async function registrar(f:Fixture,owner:IssueTestUser) {
  const {secret}=await response<{secret:string}>(await f.request(owner,'/profile/tokens','POST',
    {name:'Регистрация приложений',scopes:['write']}),201);
  return (input:unknown={...metadata,scope:'read offline_access'})=>fetch(f.base+'/oauth/register',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(input),
  });
}

test('MCP public client registration defaults read and offline_access to the requested grants',async t=>{
  const f=await issueFixture(t);
  const register=await registrar(f,f.member);
  const app=await response<{client_id:string;client_secret?:string;scope:string;grant_types:string[];redirect_uris:string[]}>(
    await register(metadata),201);
  assert.equal(app.client_secret,undefined);
  assert.equal(app.scope,'read offline_access');
  assert.deepEqual(app.grant_types,metadata.grant_types);
  assert.deepEqual(app.redirect_uris,metadata.redirect_uris);
  const online=await response<{scope:string}>(await register({...metadata,grant_types:['authorization_code']}),201);
  assert.equal(online.scope,'read');
  assert.deepEqual(await response(await register({...metadata,scope:'read'}),400),{error:'invalid_client_metadata'});
});

test('DCR consent is private until administrator approval and becomes private again after edits or withdrawal',async t=>{
  const f=await issueFixture(t);
  const register=await registrar(f,f.member);
  const {client_id:id}=await response<{client_id:string}>(await register(),201);
  const params={redirect_uri:metadata.redirect_uris[0]!,scope:'read',response_type:'code',
    code_challenge_method:'S256',code_challenge:randomBytes(32).toString('base64url')};
  const consent=(user:IssueTestUser,client=id)=>f.request(user,'/oauth/consent?'+new URLSearchParams({...params,client_id:client}));
  const hidden=await response(await consent(f.viewer,randomUUID()),404);
  assert.deepEqual(await response(await consent(f.viewer),404),hidden);
  await response(await consent(f.member),200);
  await response(await f.request(f.member,'/oauth/clients/'+id,'PATCH',{distributed:true}),403);
  const review='/admin/oauth/clients/'+id;
  await response(await f.request(f.member,review,'PATCH',{approved:true}),403);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,review,'PATCH',{approved:true}),200);
  await response(await consent(f.viewer),200);
  await response(await f.request(f.admin,review,'PATCH',{approved:false}),200);
  assert.deepEqual(await response(await consent(f.viewer),404),hidden);
  await response(await f.request(f.admin,review,'PATCH',{approved:true}),200);
  await response(await f.request(f.member,'/oauth/clients/'+id,'PATCH',{name:'Новое имя'}),200);
  assert.deepEqual(await response(await consent(f.viewer),404),hidden);
  await response(await consent(f.member),200);
});

test('DCR user quota spans tokens and client deletions and admits one concurrent registration at the limit',async t=>{
  const f=await issueFixture(t);
  const register=await registrar(f,f.member);
  const second=await registrar(f,f.member);
  for (let i=0;i<9;i++) {
    const app=await response<{client_id:string}>(await register(),201);
    await response(await f.request(f.member,'/oauth/clients/'+app.client_id,'DELETE'),204);
  }
  const attempts=await Promise.all([register(),second()]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,429]);
  assert.equal((await second()).status,429);
  const viewerRegister=await registrar(f,f.viewer);
  await response(await viewerRegister(),201);
  await f.db.pool.query("UPDATE oauth_registration_ledger SET at=at-interval '25 hours' WHERE actor_id=$1",[f.member.id]);
  await response(await register(),201);
});

test('DCR system quota limits concurrent registrations by distinct users and recovers after 24 hours',async t=>{
  const f=await issueFixture(t);
  const register=await registrar(f,f.member);
  const second=await registrar(f,f.viewer);
  // Existing successful registrations count after restart, including registrations of deleted clients.
  await f.db.pool.query(`INSERT INTO oauth_registration_ledger(actor_id)
    SELECT gen_random_uuid() FROM generate_series(1,99)`);
  const attempts=await Promise.all([register(),second()]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,429]);
  await f.db.pool.query("UPDATE oauth_registration_ledger SET at=at-interval '25 hours'");
  await response(await second(),201);
});

function anonymousRegistration(f:Fixture,metadata:Record<string,unknown>,extra:Record<string,string>={}) {
  return fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json',...extra},body:JSON.stringify(metadata)});
}

test('anonymous DCR trusts every registered destination, rejects cookies and honors administrator changes',async t=>{
  const f=await issueFixture(t);
  const register=(metadata:Record<string,unknown>)=>anonymousRegistration(f,{token_endpoint_auth_method:'none',...metadata});
  const uri='https://claude.ai/api/mcp/auth_callback';
  const {client_id}=await response<{client_id:string}>(await register({redirect_uris:[uri]}),201);
  const record=await f.db.pool.query('SELECT owner_id,distributed,approved FROM oauth_clients WHERE id=$1',[client_id]);
  assert.deepEqual(record.rows,[{owner_id:null,distributed:false,approved:false}]);
  for(const [key,wrong] of [['redirect_uris',[uri,'https://outside.example.test/cb']],['client_uri','https://outside.example.test']] as const)
    assert.deepEqual(await response(await register({redirect_uris:[uri],[key]:wrong}),400),
      {error:key==='redirect_uris'?'invalid_redirect_uri':'invalid_client_metadata'});
  await response(await anonymousRegistration(f,{redirect_uris:[uri]},{cookie:f.member.cookie}),403);
  await response(await anonymousRegistration(f,{redirect_uris:[uri]},{authorization:'Basic ignored'}),401);
  for(const redirect of ['https://chatgpt.com/connector_platform_oauth_redirect','http://[::1]:8787/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback','https://www.cursor.com/agents/mcp/oauth/callback',
    'http://127.0.0.1:33418','https://vscode.dev/redirect','vscode://vscode.microsoft-authentication/did-authenticate'])
    await response(await register({redirect_uris:[redirect]}),201);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const params={redirect_uri:uri,client_id,scope:'read',response_type:'code',code_challenge_method:'S256',
    code_challenge:randomBytes(32).toString('base64url'),resource:'http://taskcup.test/mcp'};
  const inspect=(spec=params)=>f.request(f.viewer,'/oauth/consent?'+new URLSearchParams(spec));
  await response(await inspect({...params,resource:'http://taskcup.test/api'}),400);
  assert.equal((await response<{unverified:boolean}>(await inspect(),200)).unverified,true);
  const review='/admin/oauth/clients/'+client_id;
  await response(await f.request(f.viewer,review,'PATCH',{approved:true}),403);
  const approved=await response<{distributed:boolean}>(await f.request(f.admin,review,'PATCH',{approved:true}),200);
  assert.equal(approved.distributed,false);
  assert.equal((await response<{unverified:boolean}>(await inspect(),200)).unverified,false);
  await response(await f.request(f.admin,review,'PATCH',{enabled:false}),200);
  await response(await inspect(),404);
  const path='/admin/mcp';
  const current=await response<Record<string,unknown>>(await f.request(f.admin,path),200);
  const next=await response<Record<string,unknown>>(await f.request(f.admin,path,'PUT',{...current,registrationOrigins:[]}),200);
  await response(await register({redirect_uris:[uri]}),400);
  const restricted=await response<Record<string,unknown>>(await f.request(f.admin,path,'PUT',{...next,
    registrationOrigins:['https://desk.example.test'],allowedDomains:['different.example.test']}),200);
  await response(await register({redirect_uris:['https://desk.example.test/cb']}),400);
  await response(await f.request(f.admin,path,'PUT',{...restricted,allowedDomains:[],
    registrationOrigins:['http://localhost:4081','vscode://warehouse.dispatch','https://desk.example.test']}),200);
  await response(await register({redirect_uris:['http://localhost:4082/finish']}),400);
  await response(await register({redirect_uris:['vscode://warehouse.manager/finish']}),400);
  await response(await register({redirect_uris:['http://localhost:4081/finish','vscode://warehouse.dispatch/finish']}),201);
  await response(await register({redirect_uris:['https://desk.example.test/cb']}),201);
});

test('anonymous DCR counts concurrent successes per address and across the anonymous registration pool',async t=>{
  const f=await issueFixture(t);
  const register=()=>anonymousRegistration(f,{...metadata,redirect_uris:['http://127.0.0.1:33418/callback']});
  const ok=await response<{client_id:string}>(await register(),201);
  const {rows:[entry]}=await f.db.pool.query('SELECT host(ip) AS ip FROM audit_entries WHERE object_id=$1 AND action=$2',[ok.client_id,'oauth.register']);
  assert.ok(entry?.ip);
  const seed=(ip:string,count:number)=>f.db.pool.query(`INSERT INTO oauth_registration_ledger(actor_id,ip)
    SELECT NULL,$1::inet FROM generate_series(1,$2::int)`,[ip,count]);
  await seed(entry.ip,8);
  assert.deepEqual((await Promise.all([register(),register()])).map(r=>r.status).sort(),[201,429]);
  await f.db.pool.query("UPDATE oauth_registration_ledger SET at=at-interval '25 hours'");
  await seed('192.0.2.4',99);
  assert.deepEqual((await Promise.all([register(),register()])).map(r=>r.status).sort(),[201,429]);
});

test('rejected anonymous metadata consumes the IP and site attempt budgets before client creation',async t=>{
  const f=await issueFixture(t);
  const register=()=>anonymousRegistration(f,{redirect_uris:['https://untrusted.example.test/cb']});
  await response(await register(),400);
  await f.db.pool.query("UPDATE mcp_budgets SET spent=29 WHERE starts_with(subject,'dcr/ip/')");
  assert.deepEqual((await Promise.all([register(),register()])).map(r=>r.status).sort(),[400,429]);
  assert.equal((await f.db.pool.query("SELECT spent FROM mcp_budgets WHERE subject='dcr/site'")).rows[0]?.spent,2);
  await f.db.pool.query("UPDATE mcp_budgets SET spent=CASE WHEN subject='dcr/site' THEN 300 ELSE 0 END");
  await response(await register(),429);
  await f.db.pool.query("UPDATE mcp_budgets SET reset_at=now()-interval '1 second'");
  await response(await register(),400);
  assert.equal((await f.db.pool.query('SELECT FROM oauth_clients WHERE owner_id IS NULL')).rowCount,0);
});

test('a full anonymous daily pool preserves capacity for personal registrations',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query(`INSERT INTO oauth_registration_ledger(ip)
    SELECT inet '192.0.2.1'+n FROM generate_series(0,99) n`);
  const personal=await registrar(f,f.member);
  await response(await personal(),201);
  await response(await anonymousRegistration(f,{redirect_uris:['https://claude.ai/cb']}),429);
  await f.db.pool.query(`INSERT INTO oauth_registration_ledger(actor_id)
    SELECT gen_random_uuid() FROM generate_series(1,98)`);
  const personalAtLimit=await Promise.all([personal(),personal()]);
  assert.deepEqual(personalAtLimit.map(r=>r.status).sort(),[201,429]);
});

test('IPv6 daily registrations share a prefix and each prefix has its own minute budget',async t=>{
  const f=await issueFixture(t);
  const original=process.env.TRUSTED_PROXY_HOST;
  delete process.env.TRUSTED_PROXY_HOST;
  t.after(()=>{if(original===undefined) delete process.env.TRUSTED_PROXY_HOST; else process.env.TRUSTED_PROXY_HOST=original;});
  const register=(ip:string)=>anonymousRegistration(f,{redirect_uris:['https://claude.ai/cb']},{'x-forwarded-for':ip});
  const {client_id}=await response<{client_id:string}>(await register('2001:db8:1:a::1'),201);
  const audited=await f.db.pool.query('SELECT host(ip) AS ip FROM audit_entries WHERE object_id=$1',[client_id]);
  assert.deepEqual(audited.rows,[{ip:'127.0.0.1'}]);
  process.env.TRUSTED_PROXY_HOST='127.0.0.1';
  await f.db.pool.query(`INSERT INTO oauth_registration_ledger(ip)
    SELECT inet '2001:db8:1:a::1' FROM generate_series(1,9)`);
  await response(await register('2001:db8:1:a::1'),201);
  await response(await register('2001:db8:1:a::2'),429);
  await response(await register('2001:db8:1:b::1'),201);
  await f.db.pool.query("UPDATE mcp_budgets SET spent=30 WHERE starts_with(subject,'dcr/ip/')");
  await response(await register('2001:db8:1:b::2'),429);
  await response(await register('2001:db8:1:c::1'),201);
});

test('retention retires only unused unreviewed anonymous clients older than 24 hours',async t=>{
  const f=await issueFixture(t);
  const anonymous=async()=> (await response<{client_id:string}>(await anonymousRegistration(f,{redirect_uris:['https://claude.ai/cb']}),201)).client_id;
  const personal=await registrar(f,f.member);
  const {client_id:owned}=await response<{client_id:string}>(await personal(),201);
  const [expired,active,approved,inFlight]=await Promise.all([anonymous(),anonymous(),anonymous(),anonymous()]);
  await f.db.pool.query(`UPDATE oauth_clients SET created_at=now()-interval '25 hours',approved=(id=$1)
    WHERE id=ANY($2::uuid[])`,[approved,[expired,active,approved,inFlight,owned]]);
  await f.db.pool.query("INSERT INTO oauth_grants(client_id,user_id,scopes,resource) VALUES($1,$2,'{read}','http://taskcup.test/mcp')",[active,f.member.id]);
  const fresh=await anonymous();
  const {OAuthRetention}=await import('../src/modules/oauth/retention');
  const retention=f.app.get(OAuthRetention);
  const connection=await f.db.pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT FROM oauth_clients WHERE id=$1 FOR SHARE',[inFlight]);
    await retention.purge();
    await connection.query("INSERT INTO oauth_grants(client_id,user_id,scopes,resource) VALUES($1,$2,'{read}','http://taskcup.test/mcp')",[inFlight,f.member.id]);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
  await retention.purge();
  const {rows}=await f.db.pool.query<{id:string}>('SELECT id FROM oauth_clients ORDER BY id');
  assert.deepEqual(rows.map(r=>r.id),[active,approved,inFlight,fresh,owned].sort());
});
