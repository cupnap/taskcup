import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {test} from 'node:test';
import {SecretStore} from '../src/modules/secrets';
import {issueFixture,response} from './issues-fixture';
import {until} from './fixtures/webhooks';

for (const [name,scopes,kept] of [
  ['a delegated application link',['read','offline_access'],undefined],
  ['a link that the person narrowed to releases',['read','project:admin','offline_access'],['read','project:releases','offline_access']],
] as const) test('two Taskcups establish, refresh and disconnect '+name+' over TLS',async t=>{
  const child=fork(join(__dirname,'fixtures/oauth-peer-provider.ts'),[],{execArgv:['--import','tsx'],stdio:['ignore','ignore','inherit','ipc']});
  const exited=once(child,'exit');
  t.after(async()=>{if(child.connected)child.disconnect();await exited;});
  const [remote]=await Promise.race([once(child,'message'),exited.then(()=>{throw Error('Peer did not start');})]) as [{origin:string;cookie:string}];
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const origin='https://office.example.test';
  const before=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  t.after(()=>{if(before===undefined) delete process.env.OUTBOUND_ALLOWLIST;else process.env.OUTBOUND_ALLOWLIST=before;});
  process.env.APP_ORIGIN=origin;
  const remoteHeaders={origin:remote.origin,cookie:remote.cookie,'x-taskcup-request':'1','content-type':'application/json'};
  const app=await response<{id:string;secret:string}>(await fetch(remote.origin+'/api/oauth/clients',{method:'POST',headers:remoteHeaders,
    body:JSON.stringify({name:'Производственный Taskcup',redirectUris:[origin+'/api/oauth/peers/callback'],scopes})}),201);
  const local=(cookie:string,path:string,method='GET',body?:unknown)=>fetch(f.base+path,{method,redirect:'manual',
    headers:{origin,cookie,'x-taskcup-request':'1','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const peer=await response<{id:string}>(await local(f.admin.cookie,'/admin/oauth/peers','POST',{
    name:'Трекер склада',origin:remote.origin,clientId:app.id,secret:app.secret,scopes,
  }),201);
  const profile='/profile/oauth/peers';
  const path=profile+'/'+peer.id;
  const {url}=await response<{url:string}>(await local(f.member.cookie,path+'/connect','POST',{}),201);
  const auth=await fetch(url,{headers:{cookie:remote.cookie},redirect:'manual'});
  assert.equal(auth.status,303);
  const consent=new URL(auth.headers.get('location')!);
  const review=await response<{review_token:string}>(await fetch(remote.origin+'/api/oauth/consent'+consent.search,{headers:remoteHeaders}),200);
  const callback=await response<{url:string}>(await fetch(remote.origin+'/api/oauth/consent'+(kept ? '/narrowed' : ''),{method:'POST',headers:remoteHeaders,
    body:JSON.stringify({...Object.fromEntries(consent.searchParams),review_token:review.review_token,...(kept ? {scopes:kept} : {allow:true})})}),200);
  const destination=new URL(callback.url);
  assert.equal(destination.origin,origin);
  assert.equal((await local(f.member.cookie,'/oauth/peers/callback'+destination.search)).status,303);

  const connected=async()=>{
    const page=await response<{items:{status:string;resources:{url:string;scopes:string[]}[]}[]}>(await local(f.member.cookie,profile),200);
    return page.items[0]?.status==='connected' ? page.items[0] : undefined;
  };
  const first=await until(connected,'live Taskcup resource discovery',10_000);
  assert.deepEqual(first.resources[0]?.scopes,kept ?? scopes);
  assert.equal(first.resources[0]?.url,remote.origin);
  const {rows:[link]}=await f.db.pool.query<{id:string}>('SELECT id FROM oauth_peer_links WHERE peer_id=$1 AND NOT invalidated',[peer.id]);
  const bundle=async()=>JSON.parse((await f.app.get(SecretStore).read(f.db.pool,{namespace:'oauth-peer-link',reference:link!.id}))!) as {access:string;refresh:string};
  const oldTokens=await bundle();
  await response(await local(f.member.cookie,path+'/refresh','POST',{}),204);
  const renewed=await until(connected,'real refresh-token grant',10_000);
  assert.deepEqual(renewed.resources[0]?.scopes,kept ?? scopes);
  const current=await bundle();
  assert.notEqual(current.access,oldTokens.access);
  assert.notEqual(current.refresh,oldTokens.refresh);
  const bearer={authorization:'Bearer '+current.access};
  await response(await fetch(remote.origin+'/api/projects',{headers:bearer}),200);
  await response(await local(f.member.cookie,path,'DELETE'),204);
  await until(async()=> (await fetch(remote.origin+'/api/projects',{headers:bearer})).status===401 || undefined,'remote family revocation');
});
