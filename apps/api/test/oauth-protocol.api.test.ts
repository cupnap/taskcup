import assert from 'node:assert/strict';
import {createPublicKey,randomBytes,randomUUID,verify} from 'node:crypto';
import {test} from 'node:test';
import {tokenHash} from '../src/core';
import {response} from './issues-fixture';

import {oauthFixture as setup,type Tokens} from './fixtures/oauth';

test('authorization validates exact URI, PKCE and consent, preserves state on denial', async t=>{
  const f=await setup(t);
  const consent='/oauth/consent?'+new URLSearchParams(f.params);
  const info=await response<{name:string;redirect_uri:string;scopes:string[]}>(await f.request(f.member,consent),200);
  assert.equal(info.name,'Клиент склада');
  assert.deepEqual(info.scopes,f.params.scope.split(' '));
  assert.equal(info.redirect_uri,f.params.redirect_uri);
  for(const change of [{redirect_uri:f.params.redirect_uri+'x'},{code_challenge_method:'plain'},{scope:'system:admin'}, {code_challenge:''}])
    assert.equal((await f.request(f.member,'/oauth/consent','POST',{...f.params,...change,allow:true})).status,400);
  const denied=await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',{...f.params,allow:false}),200);
  assert.equal(new URL(denied.url).searchParams.get('error'),'access_denied');
  assert.equal((await f.db.pool.query('SELECT FROM oauth_grants')).rowCount,0);
  await f.db.pool.query('UPDATE oauth_clients SET distributed=false WHERE id=$1',[f.clientId]);
  assert.deepEqual(await response(await f.request(f.member,consent),404),await response(await f.request(f.member,
    '/oauth/consent?'+new URLSearchParams({...f.params,client_id:randomUUID()})),404));
});

test('Taskcup as OIDC identity provider signs nonce, audience and verified profile with published key',async t=>{
  const f=await setup(t);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const code=await f.code();
  const mismatch=await response<{error:string}>(await f.exchange(code,{code_verifier:randomBytes(32).toString('base64url')}),400);
  assert.equal(mismatch.error,'invalid_grant');
  const tokens=await response<Tokens>(await f.exchange(code),200);
  const [h,b,s]=tokens.id_token.split('.');
  const header=JSON.parse(Buffer.from(h!,'base64url').toString());
  const claims=JSON.parse(Buffer.from(b!,'base64url').toString());
  const jwks=await response<{keys:{kid:string;kty:string;n:string;e:string;d?:string}[]}>(await fetch(f.base+'/oauth/jwks'),200);
  const key=jwks.keys.find(k=>k.kid===header.kid)!;
  assert.equal(key.d,undefined);
  assert.equal(header.alg,'RS256');
  assert.ok(verify('RSA-SHA256',Buffer.from(h+'.'+b),createPublicKey({key,format:'jwk'}),Buffer.from(s!,'base64url')));
  assert.equal(claims.iss,'http://taskcup.test');
  assert.equal(claims.aud,f.clientId);
  assert.equal(claims.nonce,f.params.nonce);
  assert.equal(claims.sub,f.member.id);
  assert.equal(claims.email_verified,true);
  assert.ok(claims.exp>claims.iat);
  const user=await response<{sub:string;name:string;email_verified:boolean}>(await fetch(f.base+'/oauth/userinfo',
    {headers:{Authorization:'Bearer '+tokens.access_token}}),200);
  assert.equal(user.sub,f.member.id);
  assert.equal(user.email_verified,true);
  assert.equal(user.name,'Ведущий Карандашей');
  assert.equal((await f.introspect(tokens.access_token)).active,true);
  assert.equal((await f.exchange(code)).status,400);
  assert.equal((await f.introspect(tokens.access_token)).active,false);
});

test('simultaneous refresh returns the same live pair; reuse after the overlap retires the family and idle refresh expires',async t=>{
  const f=await setup(t);
  const tokens=await response<Tokens>(await f.exchange(await f.code()),200);
  const rotate=()=>f.form('token',{grant_type:'refresh_token',refresh_token:tokens.refresh_token});
  const results=await Promise.all([rotate(),rotate()]);
  assert.deepEqual(results.map(x=>x.status),[200,200]);
  const [latest,duplicate]=await Promise.all(results.map(async r=>await r.json() as Tokens)) as [Tokens,Tokens];
  assert.ok(latest.access_token===duplicate.access_token && latest.refresh_token===duplicate.refresh_token);
  assert.equal((await f.introspect(latest.access_token)).active,true);
  assert.equal((await f.introspect(latest.refresh_token)).active,true);
  await f.db.pool.query("UPDATE oauth_refresh_tokens SET used_at=now()-interval '31 seconds' WHERE token_hash=$1",
    [tokenHash(tokens.refresh_token)]);
  assert.deepEqual(await response(await rotate(),400),{error:'invalid_grant'});
  assert.equal((await f.introspect(latest.access_token)).active,false);
  assert.equal((await f.introspect(latest.refresh_token)).active,false);
  const fresh=await response<Tokens>(await f.exchange(await f.code()),200);
  await f.db.pool.query("UPDATE oauth_refresh_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",[tokenHash(fresh.refresh_token)]);
  assert.equal((await f.form('token',{grant_type:'refresh_token',refresh_token:fresh.refresh_token})).status,400);
  assert.equal((await f.form('revoke',{token:fresh.access_token})).status,200);
  assert.equal((await f.introspect(fresh.access_token)).active,false);
});

test('client credentials bind an active service account; malformed client auth and a disabled account cannot issue tokens',async t=>{
  const f=await setup(t,true);
  const request={grant_type:'client_credentials',scope:'read'};
  assert.equal((await f.form('token',request,'Basic malformed')).status,401);
  assert.equal((await f.form('token',{...request,scope:'unknown'})).status,400);
  const tokens=await response<Tokens>(await f.form('token',request),200);
  assert.equal(tokens.refresh_token,undefined);
  assert.equal(tokens.id_token,undefined);
  assert.equal((await f.introspect(tokens.access_token)).sub,f.account);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.account]);
  assert.equal((await f.introspect(tokens.access_token)).active,false);
  assert.equal((await f.form('token',request)).status,400);
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.account]);
  assert.equal((await f.introspect(tokens.access_token)).active,false);
});

test('a reviewed grant is single-use and bound to the displayed app, parameters and exact browser session',async t=>{
  const f=await setup(t);
  const review=async()=> (await response<{review_token:string}>(await f.request(f.member,
    '/oauth/consent?'+new URLSearchParams(f.params)),200)).review_token;
  const grant=(review_token:string,params=f.params,user=f.member)=>f.request(user,'/oauth/consent','POST',{...params,allow:true,review_token});
  const ticket=await review();
  assert.equal(typeof ticket,'string');
  assert.equal((await grant(ticket,{...f.params,state:'changed'})).status,409);
  assert.equal((await grant(ticket,f.params,f.viewer)).status,409);
  await f.db.pool.query("UPDATE oauth_clients SET name='Другое имя' WHERE id=$1",[f.clientId]);
  assert.equal((await grant(ticket)).status,409);
  const current=await review();
  assert.equal((await grant(current)).status,200);
  assert.equal((await grant(current)).status,409);
});

test('fresh OIDC authentication rejects an existing session and accepts a session created after authorization started',async t=>{
  const f=await setup(t);
  const params={...f.params,prompt:'login',max_age:'0'};
  const start=await fetch(f.base+'/oauth/authorize?'+new URLSearchParams(params),{headers:{cookie:f.member.cookie},redirect:'manual'});
  assert.equal(start.status,303);
  const query=new URL(start.headers.get('location')!).search;
  const before=await response<{error:{code:string}}>(await f.request(f.member,'/oauth/consent'+query),403);
  assert.equal(before.error.code,'OAUTH_LOGIN_REQUIRED');
  const session=randomBytes(32).toString('hex');
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",[f.member.id,tokenHash(session)]);
  const signedIn={...f.member,cookie:'taskcup_session='+session};
  const {review_token}=await response<{review_token:string}>(await f.request(signedIn,'/oauth/consent'+query),200);
  assert.equal((await f.request(signedIn,'/oauth/consent','POST',{...Object.fromEntries(new URLSearchParams(query)),allow:true,review_token})).status,200);
});

test('public PKCE clients and post-authenticated clients can exchange only their own code and scopes',async t=>{
  const f=await setup(t);
  const header={Authorization:'Bearer irrelevant'};
  const id=randomUUID();
  await f.db.pool.query(`INSERT INTO oauth_clients(id,owner_id,name,redirect_uris,domains,scopes,distributed,auth_method)
    VALUES($1,$2,'Браузер',$3,ARRAY['app.example.test'],ARRAY['openid'],true,'none')`,[id,f.admin.id,[f.params.redirect_uri]]);
  const params={...f.params,client_id:id,scope:'openid'};
  const {review_token}=await response<{review_token:string}>(await f.request(f.member,'/oauth/consent?'+new URLSearchParams(params)),200);
  const {url}=await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',{...params,allow:true,review_token}),200);
  const code=new URL(url).searchParams.get('code')!;
  assert.equal((await f.exchange(code)).status,400);
  const post=(body:Record<string,string>)=>fetch(f.base+'/oauth/token',{method:'POST',body:new URLSearchParams(body)});
  const tokens=await response<Tokens>(await post({client_id:id,grant_type:'authorization_code',code,code_verifier:f.verifier,
    redirect_uri:params.redirect_uri}),200);
  assert.equal(tokens.refresh_token,undefined);
  header.Authorization='Bearer '+tokens.access_token;
  assert.deepEqual(await response(await fetch(f.base+'/oauth/userinfo',{headers:header}),200),{sub:f.member.id});
  assert.deepEqual(await response(await fetch(f.base+'/oauth/accessible-resources',{headers:header}),200),[]);
  assert.equal((await fetch(f.base+'/projects',{headers:header})).status,403);
  assert.deepEqual(await f.introspect(tokens.access_token),{active:false});
  await f.db.pool.query("UPDATE oauth_clients SET auth_method='client_secret_post' WHERE id=$1",[f.clientId]);
  const another=await f.code();
  const postParams={grant_type:'authorization_code',code:another,code_verifier:f.verifier,redirect_uri:f.params.redirect_uri,
    client_id:f.clientId,client_secret:f.secret};
  assert.equal((await f.exchange(another)).status,401);
  assert.equal((await post(postParams)).status,200);
});

test('a silent authorization can reuse previously consented scopes but cannot restore withdrawn access',async t=>{
  const f=await setup(t);
  const p={...f.params,scope:'read openid',prompt:'none'};
  const start=async()=>new URL((await fetch(f.base+'/oauth/authorize?'+new URLSearchParams(p),
    {headers:{cookie:f.member.cookie},redirect:'manual'})).headers.get('location')!).searchParams;
  assert.equal((await start()).get('error'),'consent_required');
  await f.code();
  assert.ok((await start()).get('code'));
  await f.db.pool.query('UPDATE oauth_grants SET revoked_at=now() WHERE user_id=$1',[f.member.id]);
  assert.equal((await start()).get('error'),'consent_required');
  assert.equal((await f.db.pool.query('SELECT FROM oauth_grants WHERE revoked_at IS NULL')).rowCount,0);
});

test('a revoked grant wins against queued code exchange and silent authorization',async t=>{
  const f=await setup(t);
  const code=await f.code();
  const gate=await f.db.pool.connect();
  const pending:Promise<Response>[]=[];
  try {
    await gate.query('BEGIN');
    await gate.query('UPDATE oauth_grants SET revoked_at=now() WHERE user_id=$1',[f.member.id]);
    pending.push(f.exchange(code));
    pending.push(fetch(f.base+'/oauth/authorize?'+new URLSearchParams({...f.params,scope:'openid',prompt:'none'}),
      {headers:{cookie:f.member.cookie},redirect:'manual'}));
    const until=Date.now()+3000;
    for (;;) {
      const {rows:[blocked]}=await f.db.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%oauth_live_grants%'`);
      if (blocked!.n===2) break;
      assert.ok(Date.now()<until,'both requests reached the grant lock');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    await gate.query('COMMIT');
    const [exchange,silent]=await Promise.all(pending);
    assert.equal((await response<{error:string}>(exchange!,400)).error,'invalid_grant');
    assert.equal(new URL(silent!.headers.get('location')!).searchParams.get('error'),'consent_required');
    assert.equal((await f.db.pool.query('SELECT FROM oauth_access_tokens')).rowCount,0);
    assert.equal((await f.db.pool.query('SELECT FROM oauth_grants WHERE revoked_at IS NULL')).rowCount,0);
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
    await Promise.allSettled(pending);
  }
});

test('authorization_code rejects control characters and replay of a consumed code after its short exchange lifetime',async t=>{
  const f=await setup(t);
  const code=await f.code();
  const broken=await f.exchange(code,{redirect_uri:f.params.redirect_uri+'\u0000'});
  assert.equal(broken.status,400);
  const issued=await response<Tokens>(await f.exchange(code),200);
  await f.db.pool.query("UPDATE oauth_codes SET expires_at=now()-interval '1 second' WHERE code_hash=$1",[tokenHash(code)]);
  assert.equal((await f.exchange(code)).status,400);
  assert.equal((await f.introspect(issued.refresh_token)).active,false);
});

test('OAuth authorization errors return state to the exact registered callback and stay local for an invalid destination',async t=>{
  const f=await setup(t);
  const request=(change:Record<string,string>)=>fetch(f.base+'/oauth/authorize?'+new URLSearchParams({...f.params,...change}),
    {headers:{cookie:f.member.cookie},redirect:'manual'});
  for (const [field,value,error] of [['scope','pii:all','invalid_scope'],['response_type','token','unsupported_response_type'],
      ['code_challenge_method','plain','invalid_request']] as const) {
    const denied=await request({[field]:value});
    assert.equal(denied.status,303);
    const location=new URL(denied.headers.get('location')!);
    assert.equal(location.origin+location.pathname,new URL(f.params.redirect_uri).origin+new URL(f.params.redirect_uri).pathname);
    assert.equal(location.searchParams.get('error'),error);
    assert.equal(location.searchParams.get('state'),f.params.state);
  }
  const unknown=await request({redirect_uri:'https://unregistered.example.test/callback',response_type:'token'});
  assert.equal(unknown.status,400);
  assert.equal(unknown.headers.get('location'),null);
});

test('a rotated refresh presented by a different authenticated client withdraws its original family',async t=>{
  const f=await setup(t);
  const issued=await response<Tokens>(await f.exchange(await f.code()),200);
  const input={grant_type:'refresh_token',refresh_token:issued.refresh_token};
  const latest=await response<Tokens>(await f.form('token',input),200);
  const second=randomUUID();
  await f.db.pool.query(`INSERT INTO oauth_clients(id,owner_id,name,redirect_uris,domains,scopes,auth_method,secret_hash)
    SELECT $1,owner_id,'Второй клиент',redirect_uris,domains,scopes,auth_method,secret_hash FROM oauth_clients WHERE id=$2`,
    [second,f.clientId]);
  const basic='Basic '+Buffer.from(second+':'+f.secret).toString('base64');
  assert.deepEqual(await response(await f.form('token',input,basic),400),{error:'invalid_grant'});
  assert.equal((await f.introspect(latest.access_token)).active,false);
  const {rows}=await f.db.pool.query("SELECT oauth_client_id,object_id,object_name FROM audit_entries WHERE event='oauthReuseDetected'");
  assert.deepEqual(rows,[{oauth_client_id:second,object_id:f.clientId,object_name:'Клиент склада'}]);
  assert.equal((await f.introspect(latest.refresh_token)).active,false);
});

test('configured refresh overlap keeps the first response and does not extend its deadline on retry',async t=>{
  const previous=process.env.OAUTH_REFRESH_REUSE_SECONDS;
  process.env.OAUTH_REFRESH_REUSE_SECONDS='60';
  t.after(()=>{
    if(previous===undefined) delete process.env.OAUTH_REFRESH_REUSE_SECONDS;
    else process.env.OAUTH_REFRESH_REUSE_SECONDS=previous;
  });
  const f=await setup(t);
  const issued=await response<Tokens>(await f.exchange(await f.code()),200);
  const rotate=(scope:string)=>f.form('token',{grant_type:'refresh_token',refresh_token:issued.refresh_token,scope});
  const pair=await response<Tokens>(await rotate('read profile'),200);
  const hash=tokenHash(issued.refresh_token);
  await f.db.pool.query("UPDATE oauth_refresh_tokens SET used_at=now()-interval '45 seconds' WHERE token_hash=$1",[hash]);
  const retry=await response<Tokens>(await rotate('profile read'),200);
  assert.ok(pair.access_token===retry.access_token && pair.refresh_token===retry.refresh_token);
  assert.deepEqual(await response(await rotate('read'),400),{error:'invalid_scope'});
  assert.equal((await f.db.pool.query("SELECT FROM oauth_refresh_tokens WHERE token_hash=$1 AND used_at<now()-interval '40 seconds'",[hash])).rowCount,1);
  await f.db.pool.query("UPDATE oauth_refresh_tokens SET used_at=now()-interval '61 seconds' WHERE token_hash=$1",[hash]);
  assert.deepEqual(await response(await rotate('read profile'),400),{error:'invalid_grant'});
  assert.equal((await f.introspect(pair.refresh_token)).active,false);
});
