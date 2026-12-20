import assert from 'node:assert/strict';
import {test} from 'node:test';
import {until} from './fixtures/webhooks';
import {PassSource,passFixture,sourceIssue} from './fixtures/project-sync-pass';

test('new source types and categorized statuses are installed with the issue and reused on catch-up',async t=>{
  const type={id:'package',name:'Shipment'},status={id:'loaded',name:'Loaded',category:'done' as const};
  const source=Object.assign(new PassSource(1),{environment:async()=>({statuses:[status],types:[type]}),
    issue:(n:number)=>({...sourceIssue(n),type,status})});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const current=async()=>(await f.db.pool.query(`SELECT t.name AS type,s.name AS status,s.category FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id JOIN peer_sync_bindings b ON b.issue_id=i.id
    WHERE b.site_id=(SELECT site_id FROM peer_project_passes WHERE source_site_id=$1)`,[f.site.id])).rows;
  assert.deepEqual(await current(),[{type:type.name,status:status.name,category:'done'}]);
  source.changeItems=[source.issue(1)];
  await f.wake();
  await f.phase('changes');
  assert.equal((await current()).length,1);
});

test('source renames follow installed status and type identities and preserve local edits',async t=>{
  const status={id:'review',name:'Review dispatch',category:'in-progress' as const},type={id:'return',name:'Return shipment'};
  const source=Object.assign(new PassSource(1),{environment:async()=>({statuses:[status],types:[type]}),
    issue:(n:number)=>({...sourceIssue(n),type,status})});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const current=async()=>(await f.db.pool.query(`SELECT t.id AS type_id,s.id AS status_id,t.name AS type,s.name AS status
    FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id
    WHERE b.site_id=(SELECT site_id FROM peer_project_passes WHERE source_site_id=$1)`,[f.site.id])).rows[0];
  const initial=await current();
  type.name='Return to supplier';status.name='Awaiting dispatch';
  source.changeItems=[source.issue(1)];
  const calls=source.calls.length;
  await f.wake();
  await until(async()=>source.calls.slice(calls).some(c=>c.operation==='changes')&&!(await f.healthy())?.lease||undefined,'catch-up did not finish',15_000);
  await f.idle();
  assert.deepEqual(await current(),{...initial,type:type.name,status:status.name});
  const {rows:[local]}=await f.db.pool.query('SELECT catalogue_id FROM issue_types WHERE id=$1',[initial.type_id]);
  const projectId=(await f.status())!.projectId;
  const {rows:[stored]}=await f.db.pool.query('SELECT version FROM issue_type_catalogue WHERE id=$1',[local.catalogue_id]);
  const edited=await f.request(f.admin,'/projects/'+projectId+'/work-types/'+local.catalogue_id,'PATCH',{version:stored.version,name:'Local return'});
  assert.equal(edited.status,200);
  const marker=source.calls.length;
  type.name='Inspect return';
  await f.wake();
  await until(async()=>source.calls.slice(marker).some(c=>c.operation==='changes')&&!(await f.healthy())?.lease||undefined,'second catch-up did not finish',15_000);
  assert.equal((await current()).type,'Local return');

});

test('a translated source rename cannot overwrite a Russian template type or stop the pass',async t=>{
  const type={id:'legacy',name:'Legacy task',level:'standard' as const};
  const source=Object.assign(new PassSource(1),{environment:async()=>({types:[type]}),issue:(n:number)=>({...sourceIssue(n),type})});
  const f=await passFixture(t,source);
  await f.start();await f.idle();
  type.name='Задача';
  await f.wake();
  const pass=await f.idle();
  const {rows}=await f.db.pool.query("SELECT reason FROM peer_project_reports WHERE site_id=$1 AND remote_id='types:legacy'",[pass.site_id]);
  assert.deepEqual(rows,[{reason:'conflict'}]);
  const projectId=(await f.status())!.projectId;
  assert.equal((await f.db.pool.query("SELECT FROM issue_types WHERE project_id=$1 AND available AND name='Задача'",[projectId])).rowCount,1);
});
