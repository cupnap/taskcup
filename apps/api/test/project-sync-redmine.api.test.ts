import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview,ProjectSyncStatus} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {redmineDocs,redmineFixture} from './fixtures/project-source-redmine';

type Pass={phase:string;state:string;lease:string|null;remaining:number;last_problem:string|null;site_id:string};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const {base,state}=await redmineFixture(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'redmine',name:'Redmine',baseUrl:'https://redmine.example'}),201);
  // The site form requires HTTPS. The loopback fixture serves plain HTTP.
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  const path=sites+'/'+site.id;
  const settings={version:0,enabled:false,actorId:null,syncComments:false,syncAttachments:false,statuses:[]};
  const {version}=await response<{version:number}>(await f.request(f.admin,path+'/sync','PUT',{...settings,credential:{kind:'token',token:'fixture-key'}}),200);
  const action=path+'/project-sync',selection={remoteProject:'7'};
  const pass=async()=>(await f.db.pool.query<Pass>(`SELECT phase,state,lease,last_problem,site_id,
    extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining FROM peer_project_passes WHERE source_site_id=$1`,[site.id])).rows[0];
  const idle=()=>until(async()=>{
    const row=await pass();
    assert.notEqual(row?.state,'failed','worker stopped with '+row?.last_problem);
    return row?.phase==='changes' && row.state==='running' && !row.lease && row.remaining>10?row:undefined;
  },'the transfer did not finish its catch-up',30_000);
  const wake=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  const issues=async()=>(await f.db.pool.query<{remote:string;id:string;title:string;parent:string|null;subtask:boolean;author:string}>(`
    SELECT b.remote_id AS remote,i.id,i.title,pb.remote_id AS parent,t.subtask,i.author_id AS author FROM peer_project_passes p
    JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN issues i ON i.id=b.issue_id JOIN issue_types t ON t.id=i.type_id
    LEFT JOIN peer_sync_bindings pb ON pb.site_id=p.site_id AND pb.issue_id=i.parent_id
    WHERE p.source_site_id=$1 ORDER BY b.remote_id`,[site.id])).rows;
  return {f,state,path,action,selection,settings,version,pass,idle,wake,issues};
}

async function transfer(s:Awaited<ReturnType<typeof setup>>,confirmUnrestricted=true) {
  const {f,action,selection}=s;
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping:ProjectSyncMapping={types:{},statuses:{},priorities:{},people:{'5':f.member.id}};
  for (const kind of ['types','statuses','priorities'] as const) for (const option of preview.options[kind]) {
    const match=option.suggested??preview.targets[kind].find(target=>target.name.toLowerCase()===option.name.toLowerCase())?.id;
    if (match) mapping[kind][option.id]=match;
  }
  await response<ProjectSyncStatus>(await f.request(f.admin,action+'/start','POST',{...selection,...confirmUnrestricted&&{confirmUnrestricted},mapping,targetKey:preview.project.key}),200);
  return {preview,pass:await s.idle()};
}

test(redmineDocs+'Issues transfers a whole Redmine project with hierarchy, notes, files, time and people',async t=>{
  const s=await setup(t);
  const {f}=s;
  const {preview,pass}=await transfer(s);
  assert.equal(preview.project.key,'WO','the suggested key starts the transfer without an edit');
  assert.deepEqual([preview.counts.issues,preview.counts.comments,preview.counts.attachments,preview.counts.worklogs],[3,1,1,2]);
  assert.ok(preview.problems.some(p=>p.reason==='restricted'),'a private issue is reported before the transfer');
  assert.ok(preview.problems.some(p=>p.reason==='restricted-comment'),'a private note is reported before the transfer');
  assert.deepEqual(preview.options.people.map(p=>p.id).sort(),['12','5','6'],'people are offered for mapping before the start');

  const rows=await s.issues();
  assert.deepEqual(rows.map(r=>[r.remote,r.parent,r.subtask]),[['101',null,false],['102','101',true],['103','101',true]],
    'subtasks nest under their top-level ancestor');
  assert.equal(rows[0]!.author,f.member.id,'the mapped person becomes the author');
  const [root,child,grandchild]=rows;
  const comments=await until(async()=>{
    const {rows:found}=await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1',[root!.id]);
    return found.some(r=>r.body.includes('Проверил'))?found:undefined;
  },'the public note did not arrive');
  assert.ok(comments.every(r=>!r.body.includes('разглашать')),'a private note never reaches the destination');
  await until(async()=>(await f.db.pool.query("SELECT FROM issue_attachments WHERE issue_id=$1 AND name='waybill.txt' AND size=5",[root!.id])).rowCount||undefined,
    'the attachment did not arrive');
  await until(async()=>{
    const {rows:work}=await f.db.pool.query<{issue_id:string;seconds:number}>('SELECT issue_id,seconds FROM worklog_entries WHERE issue_id=ANY($1) ORDER BY seconds',
      [[root!.id,grandchild!.id]]);
    return work.length===2?work:undefined;
  },'time entries did not arrive').then(work=>assert.deepEqual(work.map(w=>[w.issue_id,w.seconds]),[[grandchild!.id,1800],[root!.id,5400]]));
  await until(async()=>(await f.db.pool.query("SELECT FROM issue_links WHERE source_id=$1 AND target_id=$2 AND kind='blocks'",
    [root!.id,child!.id])).rowCount||undefined,'the relation did not arrive');
  const {rows:reports}=await f.db.pool.query<{reason:string}>('SELECT reason FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2',[pass.site_id,'104']);
  assert.deepEqual(reports.map(r=>r.reason),['restricted']);
  const {rows:[due]}=await f.db.pool.query<{due:string}>('SELECT due_date::text AS due FROM issues WHERE id=$1',[root!.id]);
  assert.equal(due?.due,'2025-02-01');
});

test(redmineDocs+'Issues keeps the transferred project up to date after the import',async t=>{
  const s=await setup(t);
  await transfer(s);
  s.state.title='Пересчитать запас после инвентаризации';
  s.state.updated='2025-01-18T15:29:00Z';
  await s.wake();
  await until(async()=>(await s.issues()).find(r=>r.remote==='101')?.title===s.state.title||undefined,
    'the next window did not apply the Redmine change',30_000);
  assert.ok(s.state.queries.some(q=>q.get('updated_on')==='>=2025-01-18T15:25:45Z'),'the catch-up reads only issues updated since the last window');
});

test('https://www.redmine.org/projects/redmine/wiki/Rest_api waits for Retry-After and stops on a revoked key',async t=>{
  const s=await setup(t);
  await transfer(s);
  s.state.status=429;
  s.state.retryAfter='120';
  await s.wake();
  const waiting=await until(async()=>{
    const row=await s.pass();
    return row?.last_problem==='retry' && !row.lease?row:undefined;
  },'the worker did not record the rate limit',15_000);
  assert.equal(waiting.state,'running');
  assert.ok(waiting.remaining>100,'the next attempt honours Retry-After');
  s.state.status=401;
  await s.wake();
  const stopped=await until(async()=>{
    const row=await s.pass();
    return row?.state==='authorization' && !row.lease?row:undefined;
  },'a revoked key did not stop the transfer',15_000);
  assert.equal(stopped.last_problem,'authorization');
});

// https://www.redmine.org/projects/redmine/wiki/Rest_CustomFields: only an administrator reads the definitions, and only they tell
// that a field is visible to some roles. The started transfer then reads values it cannot tell apart.
for (const visible of [false,true]) {
  test('a '+(visible?'public':'closed')+' field keeps its transferred value when the key loses the right to check its visibility',async t=>{
    const s=await setup(t),{f,state}=s;
    state.admin=true;
    state.fieldVisible=visible;
    await transfer(s,false);
    const value=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
      WHERE d.name LIKE 'Severity%'`)).rows.map(row=>row.value);
    const reported=async()=>(await f.db.pool.query("SELECT FROM peer_project_reports WHERE remote_id='field:4' AND reason='unverified-field'")).rowCount===1;
    const change=async(severity:string,minute:string)=>{
      state.title='Запас, '+severity;
      state.updated='2025-01-18T15:'+minute+':00Z';
      state.edits.set(101,{custom_fields:[{id:4,name:'Severity',value:severity}],updated_on:state.updated});
      await s.wake();
      await until(async()=>(await s.issues()).find(row=>row.remote==='101')?.title===state.title||undefined,'the Redmine change did not arrive',30_000);
      await s.idle();
    };
    const transferred=await value();
    assert.equal(transferred.length,visible?1:0);
    assert.equal(await reported(),false);
    state.admin=false;
    await change('Low','29');
    assert.deepEqual(await value(),transferred,'neither a new value nor an erased one');
    assert.equal(await reported(),true,'the report names the field');
    state.admin=true;
    await change('High','31');
    await change('Low','33');
    assert.equal((await value()).length,visible?1:0);
    if (visible) assert.notDeepEqual(await value(),transferred,'the value follows the source again');
    assert.equal(await reported(),false,'the report is settled once the visibility is known');
  });
}

test('a Redmine site offers project transfers only and accepts only an API key',async t=>{
  const {f,path,settings,version}=await setup(t);
  const pair=await f.request(f.admin,path+'/sync','PUT',{...settings,version,enabled:true,actorId:f.admin.id});
  assert.equal(pair.status,409);
  assert.equal((await pair.json()).error.code,'PEER_SYNC_PAIRS_UNSUPPORTED');
  const oauth=await f.request(f.admin,path+'/sync','PUT',{...settings,version,credential:{kind:'jira-oauth',clientId:'redmine',clientSecret:'secret'}});
  assert.equal(oauth.status,400);
  const sites=await response<{items:{provider:string}[]}>(await f.request(f.admin,'/projects/'+f.main.id+'/peer-sites/available'),200);
  assert.ok(!sites.items.some(site=>site.provider==='redmine'),'remote issue links point to Jira and Taskcup sites only');
});
