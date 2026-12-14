import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test,type TestContext} from 'node:test';
import {seedPerfIssues} from '../../../apps/api/src/seed-perf.ts';
import {until,withWebhookEnv} from '../../../apps/api/test/fixtures/webhooks.ts';
import {issueFixture,response,type IssueTestUser} from '../../../apps/api/test/issues-fixture.ts';
import {designFromUrl} from '../src/design.ts';
import {figmaServer} from '../src/http.ts';
import {FigmaIntegration,type TaskcupRequester} from '../src/integration.ts';
import {FigmaStore} from '../src/store.ts';

function manifestZip(manifest:object) {
  return Uint8Array.from(execFileSync('python3',['-c',`
import io, sys, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w') as out:
    item = zipfile.ZipInfo('manifest.json')
    item.external_attr = 0o100644 << 16
    out.writestr(item, sys.stdin.read())
sys.stdout.buffer.write(buf.getvalue())
`],{input:JSON.stringify(manifest)}));
}

async function setupFigma(t:TestContext,f:Awaited<ReturnType<typeof issueFixture>>,
  projects:{projectId:string}|{projectIds:string[]},observeResponse?:(status:number,path:string)=>void) {
  const store=new FigmaStore(':memory:',randomBytes(32));
  t.after(()=>store.close());
  const passcode=randomBytes(24).toString('base64url');
  const requestTaskcup:TaskcupRequester=async (path,method,body,token)=>{
    const res=await fetch(f.base+path,{method,headers:{
      ...(token && {authorization:'Bearer '+token}),...(body && {'content-type':'application/json'}),
    },body:body?JSON.stringify(body):undefined});
    const text=await res.text();
    observeResponse?.(res.status,path);
    return {status:res.status,body:text?JSON.parse(text):null};
  };
  let integration:FigmaIntegration;
  const sidecar=figmaServer({
    lifecycle:(...args:Parameters<FigmaIntegration['lifecycle']>)=>integration.lifecycle(...args),
    taskcupEvent:(...args:Parameters<FigmaIntegration['taskcupEvent']>)=>integration.taskcupEvent(...args),
    figmaEvent:(...args:Parameters<FigmaIntegration['figmaEvent']>)=>integration.figmaEvent(...args),
    designState:(...args:Parameters<FigmaIntegration['designState']>)=>integration.designState(...args),
    synchronize:(...args:Parameters<FigmaIntegration['synchronize']>)=>integration.synchronize(...args),
  },new Map());
  await new Promise<void>(resolve=>sidecar.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>sidecar.close(()=>resolve())));
  const address=sidecar.address();
  assert.ok(address && typeof address==='object');
  const origin='http://127.0.0.1:'+address.port;
  integration=new FigmaIntegration(store,requestTaskcup,origin,passcode);
  const manifest={...JSON.parse(readFileSync(new URL('../taskcup/manifest.json',import.meta.url),'utf8')),baseUrl:origin};
  const form=new FormData();
  form.set('file',new Blob([manifestZip(manifest)],{type:'application/zip'}),'figma.zip');
  const archive=await response<{archiveId:string;manifest:object}>(await fetch(f.base+'/admin/plugins/archives',{
    method:'POST',headers:{origin:'http://taskcup.test','x-taskcup-request':'1',cookie:f.admin.cookie},body:form,
  }),201);
  assert.deepEqual(archive.manifest,manifest);
  async function finish(result:Response) {
    const {id}=await response<{id:string}>(result,202);
    await until(async ()=>{
      const operation=await response<{status:string;errorCode:string|null}>(
        await f.request(f.admin,'/admin/plugins/operations/'+id),200);
      assert.notEqual(operation.status,'failed',operation.errorCode??'');
      return operation.status==='done'?true:undefined;
    },'Figma lifecycle callback',12000);
  }
  await finish(await f.request(f.admin,'/admin/plugins','POST',{...archive,consent:true,...projects}));
  const {items:[installation]}=await response<{items:[{id:string}]}>(await f.request(f.admin,'/admin/plugins?key=figma'),200);
  return {store,origin,installed:installation!.id,passcode,finish};
}

test('Figma ZIP installs into a real project, checks viewer and editor permissions, and disables signed event processing',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Приёмка отгрузок на уральские склады',
  }),201);
  const {store,origin,installed,passcode,finish}=await setupFigma(t,f,{projectId:f.main.id});
  const modules='/plugins/modules?slot=issue.designs&projectId='+f.main.id+'&issueId=';
  const hidden=await response(await f.request(f.outsider,modules+issue.id),404);
  assert.deepEqual(await response(await f.request(f.outsider,modules+randomUUID()),404),hidden);
  async function grant(user:IssueTestUser) {
    const panel=await response<{items:{bridgeGrant:string}[]}>(await f.request(user,modules+issue.id),200);
    return panel.items[0]!.bridgeGrant;
  }
  const memberGrant=await grant(f.member);
  const viewerGrant=await grant(f.viewer);
  const design=designFromUrl('https://www.figma.com/design/FixtureDesignKey000001?node-id=43-2')!;
  const linkPath='/issues/'+issue.key+'/external-links';
  const body={url:design.url,kind:'design',display:'embed',title:'Приёмка складов'};
  function link(user:IssueTestUser,grant:string,body:object) {
    return fetch(f.base+linkPath,{method:'POST',headers:{origin:'http://taskcup.test','x-taskcup-request':'1',cookie:user.cookie,
      'x-taskcup-plugin':installed,'x-taskcup-plugin-grant':grant,'content-type':'application/json'},body:JSON.stringify(body)});
  }
  await response(await link(f.viewer,viewerGrant,body),403);
  await response(await link(f.member,memberGrant,{...body,title:4}),400);
  const created=await response<{id:string}>(await link(f.member,memberGrant,body),201);
  await until(()=>store.status(installed,issue.id,f.main.id).length?true:undefined,'durable link observation',10000);
  const webhook=(data:object)=>fetch(origin+'/figma/events',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
  });
  const event={passcode,file_key:design.fileKey,timestamp:new Date().toISOString(),webhook_id:'434'};
  assert.equal((await webhook({...event,event_type:'DEV_MODE_STATUS_UPDATE',node_id:'43:2',status:'READY_FOR_DEV'})).status,200);
  assert.equal((await webhook({...event,event_type:'FILE_UPDATE',file_name:'Распределение поставок'})).status,200);
  const {token,url}=await response<{token:string;url:string}>(await fetch(f.base+'/plugins/remote/'+installed,{
    method:'POST',headers:{origin:'http://taskcup.test','x-taskcup-request':'1',cookie:f.viewer.cookie,'content-type':'application/json',
      'x-taskcup-plugin-grant':viewerGrant},body:JSON.stringify({operation:'designs.state'}),
  }),200);
  const state=()=>fetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:'{}'});
  assert.deepEqual(await response(await state(),200),{items:[{id:created.id,status:'READY_FOR_DEV',changed:true,unavailable:false}]});
  const search=(filter:string)=>f.request(f.viewer,'/query/search?'+new URLSearchParams({q:filter}));
  const ready='figma.design-status("ready")';
  await until(async()=>{
    const result=await search('key IN '+ready+' ORDER BY key');
    if (result.status===422) return;
    const page=await response<{items:{key:string}[]}>(result,200);
    return page.items.some(item=>item.key===issue.key) || undefined;
  },'Figma status is published by the Taskcup plugin queue',12000);
  await response(await search('key IN figma.design-status("invalid")'),422);
  await until(async ()=>{
    const comments=await response<{items:{body:string}[]}>(await f.request(f.viewer,'/issues/'+issue.key+'/comments'),200);
    return comments.items.some(comment=>comment.body.includes('Linked Figma design updated')) || undefined;
  },'Figma notification delivered by the Taskcup plugin queue',12000);
  await until(async()=>{
    const runs=await response<{items:{state:string;moduleKey:string}[]}>(
      await f.request(f.admin,'/admin/plugins/figma/runs'),200);
    return runs.items.some(run=>run.moduleKey==='design-sync' && run.state==='done') || undefined;
  },'Taskcup records completed Figma synchronization',12000);
  const complete={...event,event_type:'DEV_MODE_STATUS_UPDATE',node_id:'43:2',status:'COMPLETED',
    timestamp:new Date(Date.parse(event.timestamp)+1000).toISOString()};
  assert.equal((await webhook(complete)).status,200);
  await until(async()=>{
    const result=await response<{items:{id:string}[]}>(await search('key IN '+ready+' ORDER BY key'),200);
    return result.items.length===0 || undefined;
  },'Figma status cache refreshed after transition',12000);
  await f.db.pool.query("DELETE FROM plugin_query_precomputations WHERE installation_id=$1 AND function_key='design-status'",[installed]);
  await response(await search('key IN '+ready+' ORDER BY key'),422);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_query_precomputations WHERE installation_id=$1',[installed])).rowCount,0);
  await finish(await f.request(f.admin,'/admin/plugins/figma','PATCH',{enabled:false}));
  await response(await state(),404);
  await finish(await f.request(f.admin,'/admin/plugins/figma','DELETE',{confirm:true}));
  assert.equal(store.getInstall(installed),undefined);
  const list=await response<{items:unknown[]}>(await f.request(f.admin,'/admin/plugins?key=figma'),200);
  assert.deepEqual(list.items,[]);
});

test('Figma TQL membership at and above 20,000 matching production-shaped issues',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const seeded=await seedPerfIssues(f.db.pool,'FGB',20001,{analyze:false});
  await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')",[seeded.id,f.admin.id]);
  let rejected=false;
  const {store,origin,installed,passcode}=await setupFigma(t,f,{projectIds:[f.main.id,seeded.id]},(status,path)=>{
    if (status===413 && path.endsWith('/precomputation')) rejected=true;
  });
  const {rows}=await f.db.pool.query<{id:string;number:number}>(
    'SELECT id,number FROM issues WHERE project_id=$1 ORDER BY number',[seeded.id]);
  assert.equal(rows.length,20001);
  const design=designFromUrl('https://www.figma.com/design/FixtureDesignKey000001?node-id=43-2')!;
  const add=(issue:{id:string;number:number})=>{
    const link=randomUUID();
    store.observe(installed,link,issue.id,'FGB-'+issue.number,seeded.id,design,Date.now()-10000);
    return link;
  };
  for (const row of rows.slice(0,2600)) add(row);
  const update=async(offset:number)=>fetch(origin+'/figma/events',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({event_type:'DEV_MODE_STATUS_UPDATE',
      passcode,file_key:design.fileKey,node_id:'43:2',status:'READY_FOR_DEV',timestamp:new Date(Date.now()+offset).toISOString(),webhook_id:'434'})});
  const path='/query/count?'+new URLSearchParams({q:'key IN figma.design-status("ready")'});
  const unavailable='/query/count?'+new URLSearchParams({q:'key IN figma.design-status("unknown")'});
  assert.equal((await update(0)).status,200);
  const boundary=await until(async()=>{
    const r=await f.request(f.admin,path);
    if (!r.ok) return;
    const body=await r.json() as {count:number};
    return body.count===2600?body:undefined;
  },'count is 2,600',25000);
  console.log('2,600 matching issues:',boundary);
  for (const row of rows.slice(2600,20000)) add(row);
  assert.equal((await update(1000)).status,200);
  await t.test('20,000 matching issues replace the previous complete answer',async()=>{
    await until(async()=>{
      assert.equal(rejected,false,'the 20,000 ID publication must fit the HTTP body limit');
      const result=await f.request(f.admin,path);
      const body=await response<{count:number}>(result,200);
      return body.count===20000 || undefined;
    },'count is 20,000',25000);
    console.log('20,000 matching issues are searchable');
  });
  const last=add(rows[20000]!);
  assert.equal((await update(2000)).status,200);
  const excess=await until(async()=>{
    const result=await f.request(f.admin,path);
    if (result.status===422) return await result.json() as {error:{code:string;message:string}};
  },'over-cap query returns 422',25000);
  assert.equal(excess.error.code,'PLUGIN_QUERY_RESULT_LIMIT');
  assert.match(excess.error.message,/20[, ]000/);
  await t.test('a reader outside the matching project gets the same error as for an unavailable result',async()=>{
    const hidden=await response(await f.request(f.viewer,path),422);
    assert.deepEqual(hidden,await response(await f.request(f.viewer,unavailable),422));
  });
  await t.test('a single restricted issue cannot take the visible result over the limit',async()=>{
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[seeded.id,f.viewer.id]);
    const {rows:[level]}=await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Финансовые документы',ARRAY['role:admin']) RETURNING id`,[seeded.id]);
    const restricted=rows[20000]!.id;
    await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[restricted,level!.id]);
    try {
      const hidden=await response(await f.request(f.viewer,path),422);
      assert.deepEqual(hidden,await response(await f.request(f.viewer,unavailable),422));
    } finally {
      await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE id=$1',[restricted]);
    }
  });
  const search='/query/search?'+new URLSearchParams({q:'key NOT IN figma.design-status("ready") ORDER BY updated DESC'});
  assert.deepEqual(await response(await f.request(f.admin,search),422),excess);
  for (const [language,message] of [['ru',/превышает лимит результата/],['en',/exceeding the result limit/]] as const) {
    await f.db.pool.query('UPDATE users SET language=$2 WHERE id=$1',[f.admin.id,language]);
    const localized=await response<typeof excess>(await f.request(f.admin,path),422);
    assert.equal(localized.error.code,'PLUGIN_QUERY_RESULT_LIMIT');
    assert.match(localized.error.message,message);
  }
  console.log('20,001 matching issues return an explicit limit error for count and search');
  store.forget(installed,last);
  assert.equal((await update(3000)).status,200);
  await until(async()=>{
    const result=await f.request(f.admin,path);
    if (result.status===422) return;
    return (await response<{count:number}>(result,200)).count===20000 || undefined;
  },'the complete result replaces the limit marker',25000);
});
