import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {signingKey} from '../../../examples/plugins/issue-comments/context.ts';
import {figmaServer} from '../src/http.ts';
import {FigmaIntegration,type TaskcupRequester} from '../src/integration.ts';
import {FigmaStore} from '../src/store.ts';

test('signed lifecycle, provider status, plausible Taskcup visibility, durable deduplication and disable/removal are composed',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-figma-'));
  const db=join(dir,'state.sqlite');
  const key=randomBytes(32);
  let store=new FigmaStore(db,key);
  t.after(async ()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const installationId=randomUUID(),projectId=randomUUID(),issueId=randomUUID(),linkId=randomUUID(),sub=randomUUID();
  const issueKey='SHIP-27',baseUrl='https://figma-plugin.example.test';
  const sharedSecret=randomBytes(32).toString('base64url'),apiToken='trk_'+randomBytes(32).toString('base64url');
  const passcode=randomBytes(24).toString('base64url');
  let now=Date.parse('2025-05-14T23:28:35Z');
  let visible=true,loseResponse=true;
  let queueAvailable=true,loseQueueResponse=false;
  const acceptedJobs=new Set<unknown>();
  const comments:{body:unknown;createdAt:string}[]=[];
  const notesPath='/issues/'+issueKey+'/comments';
  const file='FixtureDesignKey000001';
  const getLink='/issues/'+issueKey+'/remote-links/'+linkId;
  const taskcup:TaskcupRequester=async (path,method,body,token)=>{
    if (path==='/plugins/verify-install' && method==='POST') return {status:204,body:null};
    assert.equal(token,apiToken);
    if (path==='/plugins/queues/design-sync' && method==='POST') {
      if (!queueAvailable) return {status:503,body:null};
      acceptedJobs.add(body?.requestId??randomUUID());
      if (loseQueueResponse) {loseQueueResponse=false;throw Error('Queue accepted the request before the response was lost');}
      return {status:202,body:{id:body?.requestId??randomUUID()}};
    }
    if (path===getLink && method==='GET') {
      return visible ? {status:200,body:{
        id:linkId,application:{type:'figma',name:'Figma'},
        globalId:'figma:'+file+':43:2',object:{title:'Приёмка складов',url:'https://www.figma.com/design/'+file+'?node-id=43-2'},
      }} : {status:404,body:null};
    }
    if (path===notesPath && method==='POST') {
      comments.push({body:body?.body,createdAt:new Date(now).toISOString()});
      if (loseResponse) {loseResponse=false;throw Error('Accepted but reply was interrupted');}
      return {status:201,body:null};
    }
    if (path.startsWith(notesPath+'?') && method==='GET') return {status:200,body:{items:comments,nextCursor:null}};
    assert.fail(path);
  };
  let integration=new FigmaIntegration(store,taskcup,baseUrl,passcode,()=>now);
  const server=figmaServer(integration,new Map());
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const url='http://127.0.0.1:'+address.port;
  function send(path:string,content:object|string,headers:Record<string,string>={}) {
    return fetch(url+path,{method:'POST',headers:{'content-type':'application/json',...headers},
      body:typeof content==='string'?content:JSON.stringify(content)});
  }
  function signature(body:string,usage:'webhook'|'lifecycle') {
    const stamp=Math.floor(now/1000);
    return 't='+stamp+',v1='+createHmac('sha256',signingKey(sharedSecret,usage)).update(stamp+'.'+body).digest('hex');
  }
  async function lifecycle(event:string,extra={}){
    const raw=JSON.stringify({id:randomUUID(),installationId,baseUrl,key:'figma',event,...extra});
    return send('/lifecycle/'+event,raw,{'x-taskcup-signature':signature(raw,'lifecycle'),
      'x-taskcup-install-proof':Math.floor(now/1000)+'.'+'a'.repeat(64)});
  }
  function ticket(overrides:object={}) {
    const encode=(body:object)=>Buffer.from(JSON.stringify(body)).toString('base64url');
    const iat=Math.floor(now/1000);
    const unsigned=encode({alg:'HS256',typ:'JWT'})+'.'+encode({iss:'taskcup',aud:'figma',sub,iat,exp:iat+30,installationId,
      kind:'bridge',slot:'issue.panel',operation:'designs.state',issueId,projectId,...overrides});
    return 'Bearer '+unsigned+'.'+createHmac('sha256',signingKey(sharedSecret,'context')).update(unsigned).digest('base64url');
  }
  const state=(overrides:object={})=>send('/bridge/designs.state',{},{
    Authorization:ticket(overrides),Origin:'null',
  });
  assert.equal((await send('/figma/events','{')).status,400);
  assert.equal((await state()).status,404);
  assert.equal((await lifecycle('installed',{sharedSecret,apiToken})).status,204);
  for (const file of [db,db+'-wal']) {
    const bytes=await readFile(file);
    assert.equal(bytes.includes(sharedSecret),false);
    assert.equal(bytes.includes(apiToken),false);
  }
  const taskcupEvent=JSON.stringify({id:randomUUID(),event:'issue-extras.remote-link.changed',version:1,time:new Date(now).toISOString(),objects:[
    {kind:'issue',key:issueKey,id:issueId,projectId,remoteLinks:[{id:linkId,operation:'created'}]},
  ]});
  assert.equal((await send('/events',taskcupEvent)).status,401);
  const devStatus={event_type:'DEV_MODE_STATUS_UPDATE',timestamp:'2025-05-14T23:28:40Z',file_key:file,node_id:'43:2',
    status:'READY_FOR_DEV',webhook_id:'434',passcode,triggered_by:{id:'000000000000000001',handle:'Example Designer'},
    change_message:'New rectangle',related_links:[{id:1_000_000_000_000_000_000,name:'Issue BB-8',url:'https://issue-tracker.example.test/BB-8',
      node_id:'43:2',file_key:file}]};
  assert.equal((await send('/figma/events',{...devStatus,passcode:'invalid'})).status,400);
  now+=10000;
  assert.equal((await send('/figma/events',devStatus)).status,200);
  assert.equal((await send('/events',taskcupEvent,{'x-taskcup-signature':signature(taskcupEvent,'webhook')})).status,204);
  await t.test('linking a Figma layer restores a previously accepted Ready for dev status',async()=>{
    assert.deepEqual(await (await state()).json(),{items:[{id:linkId,status:'READY_FOR_DEV',changed:false,unavailable:false}]});
  });
  assert.equal((await send('/figma/events',{...devStatus,timestamp:new Date(now).toISOString()})).status,200);
  assert.equal((await state({kind:'frame'})).status,404);
  assert.deepEqual(await (await state({projectId:randomUUID()})).json(),{items:[]});
  const authorized=await state();
  assert.equal(authorized.headers.get('access-control-allow-origin'),'null');
  assert.deepEqual(await authorized.json(),{items:[{id:linkId,status:'READY_FOR_DEV',changed:false,unavailable:false}]});
  const changed={event_type:'FILE_UPDATE',file_key:file,file_name:'Приёмка складов',timestamp:new Date(now).toISOString(),webhook_id:22,passcode};
  await t.test('replayed Figma event retries an unacknowledged queue request once',async()=>{
    const previous=acceptedJobs.size;
    queueAvailable=false;
    assert.equal((await send('/figma/events',changed)).status,503);
    queueAvailable=true;
    assert.equal((await send('/figma/events',changed)).status,200);
    assert.equal((await send('/figma/events',changed)).status,200);
    assert.equal(acceptedJobs.size-previous,1);
  });
  await t.test('a lost queue response reuses the accepted request ID on a Figma retry',async()=>{
    const previous=acceptedJobs.size;
    const completion={...devStatus,status:'COMPLETED',timestamp:new Date(now+1000).toISOString()};
    loseQueueResponse=true;
    assert.equal((await send('/figma/events',completion)).status,503);
    assert.equal((await send('/figma/events',completion)).status,200);
    assert.equal(acceptedJobs.size-previous,1);
    const reset={...devStatus,timestamp:new Date(now+2000).toISOString()};
    assert.equal((await send('/figma/events',reset)).status,200);
  });
  await integration.deliverNotifications();
  assert.equal(comments.length,1);
  now+=5000;
  assert.equal(store.pending(now)[0]?.posting,1);
  await integration.deliverNotifications();
  assert.equal(comments.length,1);
  assert.deepEqual(await (await state()).json(),{items:[{id:linkId,status:'READY_FOR_DEV',changed:true,unavailable:false}]});
  assert.equal((await send('/figma/events',{...changed,timestamp:new Date(now).toISOString()})).status,200);
  assert.equal((await lifecycle('disabled')).status,204);
  assert.equal((await state()).status,404);
  await integration.deliverNotifications();
  assert.equal(comments.length,1);
  assert.equal((await lifecycle('enabled')).status,204);
  now+=5000;
  const nextChange={...changed,timestamp:new Date(now).toISOString()};
  assert.equal((await send('/figma/events',nextChange)).status,200);
  const secondTime=now;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  store.close();
  store=new FigmaStore(db,key);
  integration=new FigmaIntegration(store,taskcup,baseUrl,passcode,()=>now);
  await integration.deliverNotifications();
  assert.equal(comments.length,2);
  assert.equal(comments[1]!.createdAt,new Date(secondTime).toISOString());
  visible=false;
  now+=5000;
  assert.equal(await integration.figmaEvent({...changed,timestamp:new Date(now).toISOString()}),200);
  await integration.deliverNotifications();
  assert.equal(comments.length,2);
  const uninstall={id:randomUUID(),installationId,baseUrl,key:'figma',event:'uninstalled'};
  const raw=JSON.stringify(uninstall);
  assert.equal(await integration.lifecycle('/lifecycle/uninstalled',uninstall,Buffer.from(raw),signature(raw,'lifecycle'),''),204);
  assert.equal(store.getInstall(installationId),undefined);
  assert.equal(integration.designState(ticket(),{}),null);
  const replay={...uninstall,event:'installed',id:randomUUID(),sharedSecret,apiToken};
  const signed=JSON.stringify(replay);
  assert.equal(await integration.lifecycle('/lifecycle/installed',replay,Buffer.from(signed),
    signature(signed,'lifecycle'),Math.floor(now/1000)+'.'+'a'.repeat(64)),409);
});

test('native Figma companion opens only the configured Taskcup and forwards the canonical selected URL for confirmation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-figma-companion-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const builder=fileURLToPath(new URL('../companion/build.ts',import.meta.url));
  execFileSync(process.execPath,['--experimental-strip-types',builder],{env:{...process.env,
    FIGMA_COMPANION_ID:'000000000000000002',FIGMA_COMPANION_TASKCUP_ORIGIN:'https://taskcup.example.test',FIGMA_COMPANION_OUTPUT:dir}});
  const manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
  assert.deepEqual(manifest.networkAccess,{allowedDomains:['none']});
  assert.deepEqual(manifest.editorType,['figma','dev']);
  const html=await readFile(join(dir,'ui.html'),'utf8');
  const ui=/<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(ui);
  for (const [locale, language, title] of [
    ['es-MX','es','Abrir incidencia'],
    ['sw','en','Open issue'],
    ['ru-RU','ru','Открыть задачу'],
  ]) {
    const button={textContent:''};
    const root={lang:'',dir:''};
    const form={querySelector:()=>button,addEventListener:()=>undefined};
    runInNewContext(ui,{
      navigator:{language:locale},
      document:{documentElement:root,querySelector:(selector:string)=>selector==='form'?form:{}},
      addEventListener:()=>undefined,
    });
    assert.equal(button.textContent,title);
    assert.equal(root.lang,language);
  }
  const source=await readFile(join(dir,'code.js'),'utf8');
  const opened:string[]=[];
  const status:unknown[]=[];
  const backlinks:string[]=[];
  const figma={
    editorType:'figma',
    currentPage:{selection:[{id:'43:2',addDevResourceAsync:(url:string)=>{backlinks.push(url);}}]},
    showUI:()=>{},ui:{postMessage:(body:unknown)=>status.push(body),onmessage:async (_body:unknown)=>{}},
    openExternal:(url:string)=>opened.push(url),
  };
  runInNewContext(source,{figma,URL,__html__:'fixture'});
  const format='https://www.figma.com/design/FixtureDesignKey000001';
  await figma.ui.onmessage({type:'link',url:'https://evil.test/'+format,key:'SHIP-27'});
  assert.equal(opened.length,0);
  await figma.ui.onmessage({type:'link',url:format+'?node-id=43-2&not-forwarded=secret',key:'ship-27',backlink:true});
  assert.deepEqual(backlinks,['https://taskcup.example.test/browse/SHIP-27']);
  assert.equal(opened.length,1);
  const next=new URL(opened[0]!);
  assert.equal(next.origin,'https://taskcup.example.test');
  assert.equal(next.pathname,'/browse/SHIP-27');
  assert.equal(next.searchParams.get('plugin-figma'),format+'?node-id=43-2');
  assert.equal((status.at(-1) as {result:string}).result,'opened');
});
