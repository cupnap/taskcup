import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {test} from 'node:test';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {SecretStore} from '../src/modules/secrets';

test('Taskcup signs a verified user into a second Taskcup through TLS discovery, PKCE, consent and the SSO callback',async t=>{
  const child=fork(join(__dirname,'fixtures/oauth-peer-provider.ts'),[],{execArgv:['--import','tsx'],stdio:['ignore','ignore','inherit','ipc']});
  const exited=once(child,'exit');
  t.after(async ()=>{if(child.connected) child.disconnect(); await exited;});
  const [peer]=await Promise.race([once(child,'message'),exited.then(()=>{throw Error('Provider exited before listening');})]) as [{origin:string;cookie:string}];
  const f=await createTestServer();
  t.after(f.close);
  const origin='https://rp.example.test';
  const allow=process.env.OUTBOUND_ALLOWLIST;
  t.after(()=>{if(allow===undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST=allow;});
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  process.env.APP_ORIGIN=origin;
  const {rows:[rp]}=await f.db.pool.query(`INSERT INTO sso_providers(name,protocol,config,enabled,jit)
    VALUES('Taskcup соседней команды','oidc',$1,true,true) RETURNING id`,[{issuer:peer.origin}]);
  const callback=origin+'/api/sso/oidc/'+rp.id+'/callback';
  const headers={origin:peer.origin,cookie:peer.cookie,'x-taskcup-request':'1','content-type':'application/json'};
  const client=await response<{id:string;secret:string}>(await fetch(peer.origin+'/api/oauth/clients',{method:'POST',headers,
    body:JSON.stringify({name:'Склад и доставка',redirectUris:[callback],scopes:['openid','email','profile']})}),201);
  await f.db.pool.query('UPDATE sso_providers SET config=$1 WHERE id=$2',[{issuer:peer.origin,clientId:client.id},rp.id]);
  await f.app.get(SecretStore).put(f.db.pool,{namespace:'sso',reference:rp.id},client.secret);
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  const start=await fetch(f.base+'/sso/oidc/'+rp.id+'/start',{method:'POST',headers:{origin,'x-taskcup-request':'1'}});
  const loginCookie=start.headers.get('set-cookie')?.split(';')[0] ?? '';
  const {url}=await response<{url:string}>(start,201);
  assert.equal(new URL(url).origin,peer.origin);
  const auth=await fetch(url,{headers:{cookie:peer.cookie},redirect:'manual'});
  assert.equal(auth.status,303);
  const consent=new URL(auth.headers.get('location')!);
  assert.equal(consent.pathname,'/oauth/consent');
  const details=await response<{review_token:string}>(await fetch(peer.origin+'/api/oauth/consent'+consent.search,{headers}),200);
  const result=await response<{url:string}>(await fetch(peer.origin+'/api/oauth/consent',{method:'POST',headers,
    body:JSON.stringify({...Object.fromEntries(consent.searchParams),review_token:details.review_token,allow:true})}),200);
  const location=new URL(result.url);
  assert.equal(location.origin,origin);
  const complete=await fetch(f.base+'/sso/oidc/'+rp.id+'/callback'+location.search,{headers:{cookie:loginCookie},redirect:'manual'});
  assert.equal(complete.headers.get('location'),'/');
  const session=complete.headers.getSetCookie().find(c=>c.startsWith('taskcup_session='))!.split(';')[0]!;
  const person=await response<{name:string;email:string}>(await fetch(f.base+'/profile',{headers:{cookie:session}}),200);
  assert.equal(person.email,'polina@peers.test');
  assert.equal(person.name,'Полина Миронова');
});
