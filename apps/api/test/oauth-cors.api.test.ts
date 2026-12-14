import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {tokenHash} from '../src/core';
import {invalidateNetworkPolicy} from '../src/core/data-policy';
import {issueFixture,response} from './issues-fixture';

test('public PKCE browser clients can read discovery and access permitted Taskcup resources without cookies',async t=>{
  const f=await issueFixture(t);
  const origin='https://desk.example.test';
  const redirect=origin+'/oauth/callback';
  const {rows:[app]}=await f.db.pool.query<{id:string}>(`INSERT INTO oauth_clients(owner_id,name,redirect_uris,domains,scopes,auth_method,distributed)
    VALUES($1,'Планирование',$2,ARRAY['desk.example.test'],ARRAY['read'],'none',true) RETURNING id`,[f.admin.id,[redirect]]);
  const token='toa_'+randomBytes(32).toString('base64url');
  await f.db.pool.query(`WITH grant_row AS (INSERT INTO oauth_grants(client_id,user_id,scopes) VALUES($1,$2,ARRAY['read']) RETURNING id),
    family AS (INSERT INTO oauth_families(grant_id,scopes) SELECT id,ARRAY['read'] FROM grant_row RETURNING id)
    INSERT INTO oauth_access_tokens(family_id,token_hash,scopes) SELECT id,$3,ARRAY['read'] FROM family`,[app!.id,f.member.id,tokenHash(token)]);
  const root=f.base.slice(0,-4);
  for (const path of ['/.well-known/openid-configuration','/.well-known/oauth-authorization-server','/api/oauth/jwks']) {
    const publicInfo=await fetch(root+path,{headers:{origin}});
    assert.equal(publicInfo.status,200);
    assert.equal(publicInfo.headers.get('access-control-allow-origin'),'*');
  }
  const anonymousDcr=await fetch(f.base+'/oauth/register',{method:'OPTIONS',headers:{origin,
    'access-control-request-method':'POST','access-control-request-headers':'content-type'}});
  assert.equal(anonymousDcr.status,204);
  assert.equal(anonymousDcr.headers.get('access-control-allow-origin'),'*');
  assert.equal(anonymousDcr.headers.has('access-control-allow-credentials'),false);
  const preflight=await fetch(f.base+'/projects/'+f.main.id,{method:'OPTIONS',
    headers:{origin,'access-control-request-method':'GET','access-control-request-headers':'authorization'}});
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('access-control-allow-origin'),'*');
  assert.match(preflight.headers.get('access-control-allow-headers')! ,/authorization/i);
  const req=await fetch(f.base+'/projects/'+f.main.id,{headers:{origin,authorization:'Bearer '+token}});
  assert.equal((await response<{id:string}>(req,200)).id,f.main.id);
  assert.equal(req.headers.get('access-control-allow-origin'),'*');
  assert.equal(req.headers.has('access-control-allow-credentials'),false);
  const form=await fetch(f.base+'/oauth/token',{method:'POST',headers:{origin},body:new URLSearchParams({
    grant_type:'authorization_code',client_id:app!.id,code:'expired',code_verifier:'x'.repeat(43),redirect_uri:redirect})});
  assert.equal(form.status,400);
  assert.equal(form.headers.get('access-control-allow-origin'),'*');
  assert.equal((await form.json()).error,'invalid_grant');
});
test('browser CORS does not grant session, PAT, administration, installation or webhook callback access',async t=>{
  const f=await issueFixture(t);
  const origin='https://app.example.test';
  async function blocked(path:string,method:string,extras:Record<string,string>) {
    const result=await fetch(f.base+path,{method,headers:{origin,...extras},redirect:'manual'});
    assert.equal(result.headers.has('access-control-allow-origin'),false,path);
  }
  const preflight={'access-control-request-method':'POST','access-control-request-headers':'authorization'};
  for (const path of ['/admin/oauth/policy','/oauth/authorize','/oauth/consent','/oauth/clients','/oauth/register',
    '/auth/login','/plugins/verify-install','/vcs/hooks/'+randomUUID()]) await blocked(path,'OPTIONS',preflight);
  await blocked('/projects','OPTIONS',{...preflight,'access-control-request-headers':'authorization, x-taskcup-request'});
  await blocked('/projects','GET',{cookie:f.member.cookie});
  await blocked('/projects','GET',{authorization:'Bearer trk_'+randomBytes(32).toString('base64url')});
  await blocked('/projects','GET',{authorization:'Bearer toa_'+randomBytes(32).toString('base64url'),cookie:f.member.cookie});
  const csrf=await fetch(f.base+'/oauth/consent',{method:'POST',headers:{origin,cookie:f.member.cookie,
    'content-type':'application/json'},body:'{}'});
  assert.equal(csrf.status,403);
  assert.equal((await csrf.json()).error.code,'CSRF_REJECTED');
  const {rows:[policy]}=await f.db.pool.query<{version:number}>(
    "UPDATE policy_settings SET version=version+1,ip_allowlist=ARRAY['192.0.2.4/32'] RETURNING version");
  invalidateNetworkPolicy(f.db.pool,policy!.version);
  const pre=await fetch(f.base+'/projects',{method:'OPTIONS',headers:{origin,'access-control-request-method':'GET',
    'access-control-request-headers':'authorization'}});
  assert.equal(pre.status,403);
  assert.equal(pre.headers.has('access-control-allow-origin'),false);
});
