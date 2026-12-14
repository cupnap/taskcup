import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { issueFixture, response, type IssueTestUser } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';
import { ApiError } from '../src/core';
import { validateSourceKey } from '../src/modules/plugins/origin';
import { insertApiToken } from '../src/modules/tokens';

type Entry = {name:string; text?:string; mode?:number; size?:number; stored?:boolean};
function archive(entries: Entry[]) {
  return Uint8Array.from(execFileSync('python3', ['-c', `
import sys, zipfile, io, json
result=io.BytesIO()
with zipfile.ZipFile(result,"w") as archive:
  for entry in json.load(sys.stdin):
    info=zipfile.ZipInfo(entry["name"])
    info.create_system=3
    info.external_attr=entry.get("mode",0o100644)<<16
    compression=zipfile.ZIP_STORED if entry.get("stored") else zipfile.ZIP_DEFLATED
    archive.writestr(info,entry.get("text","x"*entry.get("size",1)),compress_type=compression)
sys.stdout.buffer.write(result.getvalue())
`], {input:JSON.stringify(entries),maxBuffer:20*1024*1024}));
}
function upload(base:string, actor:IssueTestUser, data:Uint8Array<ArrayBuffer>) {
  const form=new FormData();
  form.set('file',new Blob([data],{type:'application/zip'}),'панель.zip');
  return fetch(base+'/admin/plugins/archives',{method:'POST',headers:{
    cookie:actor.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  },body:form});
}
const sample=[{name:'index.html',text:'<meta charset="utf-8"><h1>График поставок</h1><script src="panel.js"></script>'},
  {name:'panel.js',text:'document.title="Поставки"'}];
const manifest={schemaVersion:1,kind:'static',key:'supply-panel',name:'Доставка',version:'1.0.0',author:'Склад',
  description:'Проверка накладных',scopes:['read'],events:[],modules:[{
    key:'supply',slot:'issue.panel',title:{en:'Supply',ru:'Доставка'},url:'/index.html',
  }]};

test('release verification rejects a canonical Base64URL string that is shorter than an Ed25519 public key',()=>{
  assert.throws(()=>validateSourceKey(Buffer.alloc(31,17).toString('base64url')),
    (error:unknown)=>error instanceof ApiError && error.getStatus()===400);
  const {publicKey}=generateKeyPairSync('ed25519');
  assert.doesNotThrow(()=>validateSourceKey(publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64url')));
});

test('revoking an administrator token during the archive download prevents the staged write',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const secret='trk_'+randomBytes(32).toString('base64url');
  const token=await f.db.transaction(({client})=>insertApiToken(client,f.admin.id,'Поставка плагинов',['system:admin'],1,secret));
  const bytes=archive([...sample,{name:'manifest.json',text:JSON.stringify(manifest)}]);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  let release:(()=>void)|undefined;
  const server=createServer((_req,res)=>{release=()=>res.end(bytes);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const pending=fetch(f.base+'/admin/plugins/archives/url',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({url:'http://127.0.0.1:'+address.port+'/warehouse.zip',sha256}),
  });
  const downloaded=await until(()=>release,'remote download is running');
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=now() WHERE id=$1',[token.id]);
  downloaded();
  await response(await pending,401);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_archives WHERE owner_id=$1',[f.admin.id])).rowCount,0);
});
test('a self-contained ZIP previews its manifest and hash, and confirmation cannot substitute its permissions',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bundle=archive([...sample,{name:'manifest.json',text:JSON.stringify(manifest)}]);
  const sha256=createHash('sha256').update(bundle).digest('hex');
  await response(await upload(f.base,f.viewer,bundle),403);
  const preview=await response<{archiveId:string;manifest:unknown;sha256:string}>(await upload(f.base,f.admin,bundle),201);
  assert.deepEqual(preview.manifest,manifest);
  assert.equal(preview.sha256,sha256);
  const confirm={manifest,archiveId:preview.archiveId,sha256,consent:true};
  await response(await f.request(f.admin,'/admin/plugins','POST',{...confirm,sha256:'0'.repeat(64)}),400);
  await response(await f.request(f.admin,'/admin/plugins','POST',{...confirm,manifest:{...manifest,scopes:['write']}}),400);
  const job=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',confirm),202);
  await until(async()=>{
    const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+job.id),200);
    return item.status==='done'?true:undefined;
  },'archive activated');
});

test('each integration ZIP installs through the upload API and console and can be disabled and removed',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const events:string[]=[];
  const service=createServer((req,res)=>{
    events.push(req.url??'');
    req.resume();
    req.once('end',()=>res.writeHead(204).end());
  });
  await new Promise<void>(done=>service.listen(0,'127.0.0.1',done));
  t.after(()=>new Promise<void>(done=>service.close(()=>done())));
  const address=service.address();
  assert.ok(address && typeof address==='object');
  const output=await mkdtemp(resolve(tmpdir(),'taskcup-plugin-archives-'));
  t.after(()=>rm(output,{recursive:true,force:true}));
  const root=resolve(__dirname,'../../..');
  const exec=promisify(execFile);
  const token='trk_'+randomBytes(32).toString('base64url');
  await f.db.transaction(({client})=>insertApiToken(client,f.admin.id,'Установка интеграций',['system:admin','project:admin','write'],1,token));
  async function cli(action:string,file:string,key:string) {
    return exec(process.execPath,['--import','tsx','docker/taskcup-plugin.ts'],{cwd:root,env:{...process.env,
      TASKCUP_URL:new URL(f.base).origin,TASKCUP_TOKEN:token,
      PLUGIN_ACTION:action,PLUGIN_ARCHIVE:file,PLUGIN_CONSENT:'1',PLUGIN_PROJECT_IDS:f.main.id,PLUGIN_KEY:key,
    }});
  }
  async function waitOperation(id:string) {
    await until(async()=>{
      const op=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
      assert.notEqual(op.status,'failed');
      return op.status==='done'||undefined;
    },'plugin operation '+id+' completed');
  }
  const remote=['confluence','figma','loom'];
  for (const name of [...remote,'zapier','make','n8n','workato','power-automate']) {
    await t.test(name,async()=>{
      await exec('python3',['plugins/tools/build-archive.py'],{cwd:root,env:{...process.env,PLUGIN:name,PLUGIN_OUTPUT:output,
        PLUGIN_REMOTE_ORIGIN:remote.includes(name)?'http://127.0.0.1:'+address.port:undefined}});
      const file=resolve(output,name+'.zip');
      const approval=await response<{archiveId:string;manifest:{key:string;version:string}}>(
        await upload(f.base,f.admin,Uint8Array.from(await readFile(file))),201);
      const key=approval.manifest.key;
      const route='/admin/plugins/'+key;
      const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
        ...approval,consent:true,projectIds:[f.main.id],
      }),202);
      await waitOperation(id);
      await waitOperation((await response<{id:string}>(await f.request(f.admin,route,'PATCH',{enabled:false,expectedVersion:approval.manifest.version}),202)).id);
      await waitOperation((await response<{id:string}>(await f.request(f.admin,route,'DELETE',{confirm:true,expectedVersion:approval.manifest.version}),202)).id);

      assert.match((await cli('install',file,key)).stdout,/installed \([\da-f-]{36}\)/);
      assert.match((await cli('disable',file,key)).stdout,/disabled \([\da-f-]{36}\)/);
      assert.match((await cli('remove',file,key)).stdout,/uninstalled \([\da-f-]{36}\)/);
      const state=await f.db.pool.query('SELECT id FROM plugin_installations WHERE key=$1',[key]);
      assert.equal(state.rowCount,0);
      assert.equal((await f.db.pool.query('SELECT id FROM plugin_archives WHERE id=$1',[approval.archiveId])).rowCount,0);
    });
  }
  assert.equal(events.filter(path=>path==='/lifecycle/installed').length,remote.length*2);
  assert.equal(events.filter(path=>path==='/lifecycle/uninstalled').length,remote.length*2);
});


test('rollback is queued, restores the previous bundled assets and rejects an outdated catalog version',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  async function install(version:string,expectedVersion?:string) {
    const next={...manifest,version};
    const zip=archive([...sample,{name:'manifest.json',text:JSON.stringify(next)}]);
    const {archiveId,sha256}=await response<{archiveId:string;sha256:string}>(await upload(f.base,f.admin,zip),201);
    const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',
      {manifest:next,archiveId,sha256,expectedVersion,consent:true}),202);
    await complete(id);
  }
  async function complete(id:string) {
    await until(async()=>{
      const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
      return item.status==='done'?true:undefined;
    },'archive operation completed');
  }
  await install('1.0.0');
  await install('1.1.0','1.0.0');
  const path='/admin/plugins/'+manifest.key+'/rollback';
  await response(await f.request(f.viewer,path,'POST',{expectedVersion:'1.1.0',consent:true}),403);
  await response(await f.request(f.admin,path,'POST',{expectedVersion:'1.0.0',consent:true}),409);
  const {id}=await response<{id:string}>(await f.request(f.admin,path,'POST',{expectedVersion:'1.1.0',consent:true}),202);
  await complete(id);
  const {items}=await response<{items:{manifest:{version:string}}[]}>(await f.request(f.admin,'/admin/plugins'),200);
  assert.equal(items[0]?.manifest.version,'1.0.0');
});

test('signed auto-updates are opt-in, reject unsigned releases and protect consent from stale writes',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64url');
  const initial=archive([...sample,{name:'manifest.json',text:JSON.stringify(manifest)}]);
  const next=archive([...sample,{name:'cargo-data.js',size:1280*1024,stored:true},
    {name:'manifest.json',text:JSON.stringify({...manifest,version:'1.1.0'})}]);
  const digest=createHash('sha256').update(next).digest('hex');
  let signed=false;
  const server=createServer((req,res)=>{
    if (req.url!=='/releases/supply.zip') {res.writeHead(404).end();return;}
    if (signed) res.setHeader('x-taskcup-plugin-signature',sign(null,Buffer.from('taskcup.plugin.archive.v1:'+digest),privateKey).toString('base64url'));
    res.end(next);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const url='http://127.0.0.1:'+address.port+'/releases/supply.zip';
  const uploaded=await response<{sha256:string}>(await upload(f.base,f.admin,next),201);
  const downloaded=await response<{sha256:string}>(await f.request(f.admin,'/admin/plugins/archives/url','POST',{url,sha256:digest}),201);
  assert.equal(uploaded.sha256,downloaded.sha256);
  const limits='/admin/plugins/archives/limits';
  const defaults=await response<{revision:number}>(await f.request(f.admin,limits),200);
  const lower={revision:defaults.revision,archiveBytes:1048576,stagedPerOwner:2};
  await response(await f.request(f.viewer,limits,'PATCH',lower),403);
  const configured=await response<{revision:number}>(await f.request(f.admin,limits,'PATCH',lower),200);
  await response(await f.request(f.admin,limits,'PATCH',lower),409);
  await response(await upload(f.base,f.admin,next),413);
  await response(await f.request(f.admin,'/admin/plugins/archives/url','POST',{url,sha256:digest}),413);
  await response(await upload(f.base,f.admin,initial),409);
  await response(await f.request(f.admin,limits,'PATCH',{revision:configured.revision,archiveBytes:8*1048576,stagedPerOwner:12}),200);
  const {archiveId,sha256}=await response<{archiveId:string;sha256:string}>(await upload(f.base,f.admin,initial),201);
  const job=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',
    {manifest,archiveId,sha256,consent:true,initialUpdateSource:{url,publicKey:key,enabled:false}}),202);
  await until(async()=>{
    const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+job.id),200);
    return item.status==='done'?true:undefined;
  },'initial package active');
  const path='/admin/plugins/'+manifest.key+'/updates';
  const get=async()=>response<{revision:number;enabled:boolean;errorCode:string|null;url:string|null}>(await f.request(f.admin,path),200);
  const before=await get();
  assert.equal(before.enabled,false);
  assert.equal(before.revision,1);
  const consent={expectedVersion:'1.0.0',revision:before.revision,enabled:true,url,publicKey:key};
  await response(await f.request(f.viewer,path,'PATCH',consent),403);
  await response(await f.request(f.admin,path,'PATCH',{...consent,url:'bad-url'}),400);
  await response(await f.request(f.admin,path,'PATCH',{...consent,publicKey:'aW52YWxpZC1zaG9ydA'}),400);
  const replacement=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('base64url');
  await response<{error:{code:string}}>(await f.request(f.admin,path,'PATCH',{...consent,url:url+'/mirror'}),409)
    .then(({error})=>assert.equal(error.code,'PLUGIN_UPDATE_SOURCE_PINNED'));
  await response<{error:{code:string}}>(await f.request(f.admin,path,'PATCH',{...consent,publicKey:replacement}),409)
    .then(({error})=>assert.equal(error.code,'PLUGIN_UPDATE_SOURCE_PINNED'));
  await response(await f.request(f.admin,path,'PATCH',consent),200);
  await response(await f.request(f.admin,path,'PATCH',consent),409);
  await until(async()=>((await get()).errorCode==='PLUGIN_RELEASE_SIGNATURE'?true:undefined),'unsigned release rejected',7000);
  signed=true;
  await f.db.pool.query('UPDATE plugin_update_sources SET next_check_at=now()');
  await until(async()=>{
    const {items}=await response<{items:{manifest:{version:string}}[]}>(await f.request(f.admin,'/admin/plugins'),200);
    return items[0]?.manifest.version==='1.1.0'?true:undefined;
  },'verified release becomes active',12000);
  const prior=await get();
  const manual={...manifest,version:'1.2.0'};
  const manualZip=archive([...sample,{name:'manifest.json',text:JSON.stringify(manual)}]);
  const preview=await response<{archiveId:string;sha256:string}>(await upload(f.base,f.admin,manualZip),201);
  const replaced=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
    ...preview,manifest:manual,expectedVersion:'1.1.0',consent:true,
    initialUpdateSource:{url:url+'/mirror',publicKey:replacement,enabled:false},
  }),202);
  await until(async()=>{
    const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+replaced.id),200);
    return item.status==='done'?true:undefined;
  },'manual package activates the new source');
  const after=await get();
  assert.equal(after.url,url+'/mirror');
  assert.equal(after.enabled,false);
  assert.equal(after.revision,prior.revision+1);
});

test('production and staged deployments have separate installations and tokens',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const content=archive([...sample,{name:'manifest.json',text:JSON.stringify(manifest)}]);
  async function bundle() {
    const {archiveId,sha256}=await response<{archiveId:string;sha256:string}>(await upload(f.base,f.admin,content),201);
    return {archiveId,sha256,manifest,consent:true};
  }
  async function waitFor(id:string) {
    await until(async()=>{
      const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
      return item.status==='done'?true:undefined;
    },'deployment activated');
  }
  const live=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',await bundle()),202);
  await waitFor(live.id);
  const stage={...await bundle(),environment:'staging'};
  await response(await f.request(f.admin,'/admin/plugins','POST',stage),400);
  await response(await f.request(f.member,'/admin/plugins','POST',{...stage,projectIds:[f.main.id]}),403);
  const preview=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{...stage,projectIds:[f.main.id]}),202);
  await waitFor(preview.id);
  const {items}=await response<{items:{id:string;key:string;environment:string;enabled:boolean;accountId:string}[]}>(
    await f.request(f.admin,'/admin/plugins?applicationKey='+manifest.key),200);
  assert.equal(items.length,2);
  const installed=items.find(item=>item.environment==='production');
  const staged=items.find(item=>item.environment==='staging');
  assert.ok(installed && staged);
  assert.notEqual(installed.id,staged.id);
  assert.notEqual(installed.key,staged.key);
  assert.notEqual(installed.accountId,staged.accountId);
  const issue=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Проверка версии в проекте поставок'}),201);
  const issueModules='/plugins/modules?slot=issue.panel&projectId='+f.main.id+'&issueId='+issue.id;
  const modules=async()=>(await response<{items:{installationId:string}[]}>(await f.request(f.member,issueModules),200)).items;
  assert.deepEqual(new Set((await modules()).map(module=>module.installationId)),new Set([installed.id,staged.id]));
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([{
    name:'Запрет приложения в проекте',blocks:['apps'],projectIds:[f.main.id],classifications:[],exceptProjectIds:[],appKeys:[manifest.key],
  }])]);
  assert.deepEqual(await modules(),[]);
  await response(await f.request(f.admin,'/admin/plugins/'+staged.key,'PATCH',{enabled:false,expectedVersion:'1.0.0'}),202);
  const {items:[production]}=await response<{items:{enabled:boolean}[]}>(
    await f.request(f.admin,'/admin/plugins?applicationKey='+manifest.key+'&environment=production'),200);
  assert.equal(production?.enabled,true);
});

test('a stalled remote lifecycle holds only its own deployment lane',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t,{OUTBOUND_TIMEOUT_MS:'20000'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  let waiting=false;
  const server=createServer(req=>{req.resume();waiting=true;});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const slow={...manifest,key:'delayed-supplier',kind:'remote',baseUrl:'http://127.0.0.1:'+address.port};
  await response(await f.request(f.admin,'/admin/plugins','POST',{manifest:slow,consent:true}),202);
  await until(()=>waiting?true:undefined,'the external supplier is holding the connection');
  const {archiveId}=await response<{archiveId:string}>(await upload(f.base,f.admin,archive(sample)),201);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{manifest,archiveId,consent:true}),202);
  await until(async()=>{
    const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
    return item.status==='done'?true:undefined;
  },'independent ZIP installation must finish while the supplier is unavailable',7000);
});
test('only administrators upload ZIPs; archive validation rejects unsafe names, symlinks, disallowed files and expansion limits',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await upload(f.base,f.viewer,archive(sample)),403);
  for (const entry of [{name:'../escape.html'},{name:'/root.css'},{name:'C:/temp/file.html'},
    {name:'link.js',mode:0o120777,text:'assets/data'},{name:'run.exe'},{name:'executable.js',mode:0o100755,text:'void 0'},{name:'run.js',text:'MZ\x00\x00'},
    {name:'too-large.js',size:2*1024*1024+1}]) {
    const res=await upload(f.base,f.admin,archive([...sample,entry]));
    assert.ok([400,413].includes(res.status),entry.name+' returned '+res.status);
  }
  await response(await upload(f.base,f.admin,archive(Array.from({length:257},(_,i)=>({name:'file'+i+'.css'})))),413);
  await response(await upload(f.base,f.admin,new Uint8Array([0,1,2])),400);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_archives')).rowCount,0);
});
test('installed bundles serve only on the cookie-free content host with sandbox CSP; disabled or deleted bundles are unavailable',async t=>{
  const f=await issueFixture(t);
  const previous=process.env.PLUGIN_ASSET_ORIGIN;
  process.env.PLUGIN_ASSET_ORIGIN='http://assets.taskcup.test';
  t.after(()=>{if (previous===undefined) delete process.env.PLUGIN_ASSET_ORIGIN; else process.env.PLUGIN_ASSET_ORIGIN=previous;});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1)',[[f.admin.id,f.member.id]]);
  const {archiveId}=await response<{archiveId:string}>(await upload(f.base,f.admin,archive(sample)),201);
  const install={manifest,consent:true,archiveId};
  await response(await f.request(f.member,'/admin/plugins','POST',install),404);
  await response(await f.request(f.admin,'/admin/plugins','POST',{...install,archiveId:randomUUID()}),404);
  await response(await f.request(f.admin,'/admin/plugins','POST',{...install,manifest:{...manifest,icon:'/missing.png'}}),400);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',install),202);
  await until(async ()=>{
    const op=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
    return op.status==='done'?true:undefined;
  },'static archive installed');
  const {items:[plugin]}=await response<{items:[{id:string}]}>(await f.request(f.admin,'/admin/plugins'),200);
  const path='/plugin-assets/'+plugin.id+'/index.html';
  const get=(host:string,authenticated=false)=>new Promise<Response>((resolve,reject)=>{
    // Node's fetch implementation replaces Host with the connection authority.
    const req=httpRequest(f.base+path,{headers:{host,...(authenticated?{cookie:f.admin.cookie}:{})}},res=>{
      const chunks:Buffer[]=[];
      res.on('data',(chunk:Buffer)=>chunks.push(chunk));
      res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,
        headers:Object.fromEntries(Object.entries(res.headers).flatMap(([key,value])=>
          typeof value==='string'?[[key,value]]:[]))})));
    });
    req.once('error',reject);
    req.end();
  });
  await response(await get('taskcup.test'),404);
  await response(await get('assets.taskcup.test',true),404);
  const res=await get('assets.taskcup.test');
  assert.equal(res.status,200);
  assert.equal(await res.text(),sample[0]!.text);
  assert.match(res.headers.get('content-security-policy')??'',/sandbox allow-scripts allow-forms allow-popups(?:;|$)/);
  assert.deepEqual(res.headers.get('content-security-policy')?.split(';').map(value=>value.trim()).filter(value=>value.startsWith('frame-ancestors')),['frame-ancestors http://taskcup.test']);
  assert.doesNotMatch(res.headers.get('content-security-policy')??'',/allow-same-origin|allow-top-navigation|unsafe-eval/);
  assert.equal(res.headers.get('x-content-type-options'),'nosniff');
  assert.equal(res.headers.get('set-cookie'),null);
  await response(await f.request(f.admin,'/admin/plugins/supply-panel','PATCH',{enabled:false}),202);
  await response(await get('assets.taskcup.test'),404);
  await response(await f.request(f.admin,'/admin/plugins/supply-panel','DELETE',{confirm:true}),202);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_archives WHERE id=$1',[archiveId])).rowCount,0);
});
