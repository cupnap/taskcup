import assert from 'node:assert/strict';
import {createHmac,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {RecordingStore} from '../src/recording.ts';
import {canonicalRecording} from '../src/recording-url.ts';
import {createLoomService} from '../src/service.ts';

const identity={installationId:'plugin',actorId:'Полина',projectId:'warehouse',issueId:'drawing'};
const share='https://www.loom.com/share/00000000000040008000000000000001';

test('https://dev.loom.com/docs/record-sdk/details/api: SDK share and embed fields yield a single canonical recording',()=>{
  const video={id:'00000000000040008000000000000001',title:'Обзор панели диспетчера',height:1080,width:1920,
    sharedUrl:share+'?sid=29436de2-ca15-4832-93d7-9153966fcecd',embedUrl:share.replace('/share/','/embed/'),
    duration:48.38,providerUrl:'https://www.loom.com'};
  assert.equal(canonicalRecording(video.sharedUrl),share);
  assert.equal(canonicalRecording(video.embedUrl),share);
  for (const value of ['http://www.loom.com/share/'+video.id,'https://loom.com.evil.test/share/'+video.id,
    'https://www.loom.com:8000/share/'+video.id,'https://anyone@loom.com/share/'+video.id,null,53])
    assert.equal(canonicalRecording(value),null);
});

test('one-use launches and scoped polling survive reopening and expire on disable or replacement', t=>{
  const directory=mkdtempSync(join(tmpdir(),'taskcup-loom-'));
  const path=join(directory,'recordings.sqlite');
  const key=Buffer.alloc(32,4);
  let store=new RecordingStore(path,key);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  store.install(identity.installationId,'signing-secret');
  const first=store.start(identity,'description',100);
  assert.equal(store.begin(first.launch,100)?.length,43);
  assert.equal(store.begin(first.launch,101),undefined);
  const next=store.start(identity,'comment',102);
  assert.equal(store.status(identity,first.poll,103),undefined);
  const token=store.begin(next.launch,103)!;
  assert.equal(store.complete(token,share,104),true);
  assert.equal(store.complete(token,share,105),true);
  const otherShare='https://www.loom.com/share/00000000000040008000000000000002';
  assert.equal(store.complete(token,otherShare,105),false);
  store.close();
  store=new RecordingStore(path,key);
  assert.equal(store.signingSecret(identity.installationId),'signing-secret');
  assert.equal(store.status({...identity,actorId:'Чужой'},next.poll,105),undefined);
  assert.equal(store.status({...identity,issueId:'other'},next.poll,105),undefined);
  assert.deepEqual(store.status(identity,next.poll,105),{target:'comment',url:share});
  store.toggle(identity.installationId,false);
  assert.equal(store.status(identity,next.poll,105),undefined);
  assert.equal(store.complete(token,share,105),false);
  store.toggle(identity.installationId,true);
  const expiring=store.start(identity,'description',200);
  assert.equal(store.begin(expiring.launch,381),undefined);
  store.remove(identity.installationId);
  assert.equal(store.signingSecret(identity.installationId),undefined);
});

test('Loom HTTP handoff checks Taskcup installation proof, user scope, one-use launch, completion URL and revocation',async t=>{
  const store=new RecordingStore(':memory:',Buffer.alloc(32,5));
  const origin='https://loom-plugin.example.test';
  const server=createLoomService(store,{origin,appId:'public-recorder-app',
    verifyInstall:async(_digest,proof)=>proof.endsWith('a'.repeat(64)),asset:async name=>name});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const base='http://127.0.0.1:'+address.port;
  assert.match((await fetch(base+'/record')).headers.get('content-security-policy')??'',/frame-ancestors 'none'/);
  const installationId=randomUUID();
  const secret=randomBytes(32).toString('base64url');
  const sub=randomUUID(),projectId=randomUUID(),issueId=randomUUID();
  const stamp=Math.floor(Date.now()/1000);
  const sign=(kind:string,raw:string)=>createHmac('sha256',Buffer.from(hkdfSync('sha256',secret,'','taskcup/plugins/v1/'+kind,32)))
    .update(raw).digest();
  const message=(event:string)=>JSON.stringify({id:randomUUID(),installationId,event,key:'loom',version:'1.0.0',baseUrl:origin,
    ...(event==='installed' && {sharedSecret:secret,apiToken:'do-not-store-this'})});
  const post=(path:string,raw:string,headers:Record<string,string>={})=>fetch(base+path,{method:'POST',
    headers:{'content-type':'application/json',...headers},body:raw});
  const callback=(path:string,raw:string,proof='a')=>post('/lifecycle/'+path,raw,{
    'x-taskcup-signature':`t=${stamp},v1=${sign('lifecycle',stamp+'.'+raw).toString('hex')}`,
    'x-taskcup-install-proof':`${stamp}.${proof.repeat(64)}`,
  });
  const installed=message('installed');
  assert.equal((await callback('installed',installed,'b')).status,401);
  assert.equal((await callback('installed',installed)).status,204);
  function ticket(operation:string,permissions:string[],actor=sub) {
    const encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    const raw=encode({alg:'HS256',typ:'JWT'})+'.'+encode({iss:'taskcup',aud:'loom',kind:'bridge',slot:'issue.panel',sub:actor,
      installationId,issueId,projectId,operation,permissions,iat:stamp,exp:stamp+30});
    return 'Bearer '+raw+'.'+sign('context',raw).toString('base64url');
  }
  const bridge=(op:string,body:object,authorization:string)=>post('/bridge/'+op,JSON.stringify(body),{authorization,origin:'null'});
  assert.equal((await bridge('record.start',{target:'comment'},ticket('record.start',[]))).status,403);
  assert.equal((await bridge('record.start',{target:'comment'},ticket('record.status',['issue.comment']))).status,401);
  const started=await bridge('record.start',{target:'comment'},ticket('record.start',['issue.comment']));
  assert.equal(started.status,201);
  assert.equal(started.headers.get('access-control-allow-origin'),'null');
  const {launch,poll}=await started.json();
  const open=()=>post('/record/session',JSON.stringify({token:launch.split('#')[1]}),{origin});
  const recorder=await open();
  assert.equal(recorder.status,200);
  assert.equal((await open()).status,404);
  const {token,publicAppId}=await recorder.json();
  assert.equal(publicAppId,'public-recorder-app');
  const finish=(url:string)=>post('/record/complete',JSON.stringify({token,url}),{origin});
  assert.equal((await finish('https://other.test/recording')).status,400);
  assert.equal((await finish(share)).status,200);
  assert.equal((await bridge('record.status',{poll},ticket('record.status',['issue.comment'],randomUUID()))).status,404);
  const current=await bridge('record.status',{poll},ticket('record.status',['issue.comment']));
  assert.deepEqual(await current.json(),{target:'comment',url:share});
  assert.equal((await callback('disabled',message('disabled'))).status,204);
  assert.equal((await finish(share)).status,404);
  const removed=message('uninstalled');
  assert.equal((await callback('uninstalled',removed)).status,204);
  assert.equal((await callback('uninstalled',removed)).status,204);
  assert.equal((await callback('installed',installed)).status,204);
  assert.equal(store.signingSecret(installationId),undefined);
});
