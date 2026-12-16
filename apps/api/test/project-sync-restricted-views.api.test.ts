import type {SourceRenderContext} from '../src/modules/peer-sync/project-source';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {deliveries,subscribe,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';
import {response} from './issues-fixture';

test('a project viewer loses every projection of a restricted import and recovers it when reopened',async t=>{
  withWebhookEnv(t);
  const source=new PassSource(2);
  const f=await passFixture(t,source);
  const projectId=(await f.start()).pass!.projectId;
  await f.phase('changes');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[projectId,f.viewer.id]);
  const {rows:[bot]}=await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account)
    VALUES('Shipping feed','shipping-feed@example.test',true) RETURNING id`);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[projectId,bot!.id]);
  const hook=await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const sub=await subscribe({...f,main:{id:projectId,key:'SHOP'}},hook.url,{actorId:bot!.id});
  const board=await response<{id:string}>(await f.request(f.admin,'/projects/'+projectId+'/boards','POST',{name:'Shipping',kind:'kanban'}),201);
  const dashboard=await response<{id:string}>(await f.request(f.admin,'/dashboards','POST',{name:'Shipping',columns:1,
    share:{kind:'project',id:projectId},widgets:[{id:randomUUID(),kind:'results',column:0,source:{kind:'tql',q:'project = SHOP'},fields:['key','title']}]}),201);
  const site=(await f.db.pool.query('SELECT site_id FROM peer_project_passes WHERE source_site_id=$1',[f.site.id])).rows[0].site_id;
  const key='SHOP-1',path='/issues/'+key,access=path+'/project-source-access';
  const peer='/issues/SHOP-2/links';
  await response(await f.request(f.admin,peer,'POST',{type:'relates',targetKey:key}),201);
  await response(await f.request(f.viewer,path+'/watchers','PUT'),200);
  await response(await f.request(f.admin,path+'/comments','POST',{body:'Dispatch receipt'}),201);
  await until(async()=>(await (await f.request(f.viewer,'/notifications')).text()).includes(key)||undefined,'viewer notification');
  const pages=['/issues/search?q='+key,'/query/search?q=project%20%3D%20SHOP','/boards/'+board.id+'/cards',
    '/boards/'+board.id+'/reports?kind=groupBy&field=status','/dashboards/'+dashboard.id+'/data',
    '/query/export?format=json&q=project%20%3D%20SHOP','/notifications',peer];
  async function check(visible:boolean) {
    for (const page of pages) {
      const result=await f.request(f.viewer,page),body=await result.text();
      assert.equal(result.status,200,page+' '+body.slice(0,200));
      assert.equal(body.includes(key),visible,page);
    }
    for (const page of [path,path+'/history',path+'/comments','/../rest/api/3/issue/'+key])
      assert.equal((await f.request(f.viewer,page)).status,visible?200:404,page);
    const card=await fetch(f.base+'/projects/'+projectId+'/imported-issue-cards/'+site+'/'+key,{headers:{cookie:f.viewer.cookie},redirect:'manual'});
    assert.equal(card.status,visible?303:404);
    if (visible) assert.equal(card.headers.get('location'),'/browse/'+key);
    assert.equal((await f.request(f.admin,path)).status,200);
  }
  await check(true);
  const {rows:slots}=await f.db.pool.query<{slot:number}>('DELETE FROM webhook_claim_slots WHERE delivery_id IS NULL RETURNING slot');
  const issue=sourceIssue(1);
  const restrict=async()=>{
    source.changeItems=[{id:issue.id,key,availability:'restricted'}];
    await f.wake();
    await until(async()=>(await f.rows())[0]?.state==='remote-unavailable'||undefined,'issue restriction');
  };
  try {
    await response(await f.request(f.admin,path,'PATCH',{title:'Confirmed dispatch'}),200);
    await until(async()=>(await deliveries(f,sub.id)).some(d=>d.status==='pending')||undefined,'queued viewer webhook');
    await restrict();
  } finally {await f.db.pool.query('INSERT INTO webhook_claim_slots(slot) SELECT unnest($1::int[])',[slots.map(s=>s.slot)]);}
  await check(false);
  assert.equal((await f.request(f.admin,path+'/security','PUT',{levelId:null})).status,409);
  const level=(await f.db.pool.query('SELECT restricted_level_id FROM peer_project_passes WHERE source_key=$1',['SHOP'])).rows[0].restricted_level_id;
  assert.equal((await f.request(f.admin,'/projects/'+projectId+'/permission-levels/'+level,'PATCH',{principals:['user:'+f.viewer.id]})).status,404);
  await check(false);
  await until(async()=>(await deliveries(f,sub.id)).some(d=>d.status==='skipped')||undefined,'restricted webhook skipped');
  assert.equal(hook.requests.length,0);
  assert.equal((await f.request(f.viewer,access+'/keep-open','POST',{})).status,404);
  source.changeItems=[issue];
  await f.wake();
  await until(async()=>(await f.request(f.viewer,path)).ok||undefined,'reopened issue');
  await check(true);
  await restrict();
  await response(await f.request(f.admin,access+'/keep-open','POST',{}),200);
  await f.wake();
  await check(true);
  const history=await response(await f.request(f.admin,path+'/history'),200);
  assert.match(JSON.stringify(history),/kept-open/);
});

test('only managers can inspect an ambiguous file at its source or release it into the issue',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const stamp=sourceIssue(1).created;
  const file={id:'91',kind:'attachment' as const,size:3,name:'manifest.txt',mediaType:'text/plain',author:null,created:stamp,updated:stamp,restricted:true};
  source.detailsByKind.attachment=[file];
  const details=source.details.bind(source);
  Object.assign(source,{details:async(...args:[...Parameters<typeof details>,SourceRenderContext?])=>{
    const page=await details(args[0],args[1],args[2],args[3]);
    return args[4]?.approvedFiles?.has(file.id)?{...page,items:page.items.map(row=>({...row,restricted:false}))}:page;
  }});
  const f=await passFixture(t,source);
  const projectId=(await f.start()).pass!.projectId;
  await f.phase('changes');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[projectId,f.viewer.id]);
  const path='/issues/SHOP-1/project-source-access';
  await until(async()=>(await f.db.pool.query('SELECT FROM peer_project_attachment_access WHERE remote_id=$1',[file.id])).rowCount||undefined,'held file');
  const current=await response<{attachments:{remoteId:string;sourceUrl:string}[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(current.attachments,[{remoteId:file.id,name:file.name,sourceUrl:'https://warehouse.example/rest/api/3/attachment/content/91'}]);
  assert.equal((await f.request(f.viewer,path)).status,403);
  assert.equal((await f.request(f.viewer,path+'/open-attachment','POST',{remoteId:file.id})).status,403);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,0);
  await response(await f.request(f.admin,path+'/open-attachment','POST',{remoteId:file.id}),200);
  await until(async()=>(await f.db.pool.query('SELECT FROM issue_attachments WHERE name=$1',[file.name])).rowCount||undefined,'approved file');
});
