import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {SourceFailure} from '../src/modules/peer-sync/project-source';

test('a project connected before the environment upgrade backfills unchanged issues without reconnecting',async t=>{
  const source=new PassSource(1),f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const [original]=await f.rows();
  const issue=source.issue;
  source.issue=n=>({...issue(n),environment:{fixVersions:['winter']}});
  Object.assign(source,{environment:async()=>({versions:[{id:'winter',name:'Winter',archived:false,released:true}]})});
  await f.wake();
  await until(async()=>!!(await f.db.pool.query(`SELECT FROM release_issue_versions m WHERE m.issue_id=$1`,[original!.id])).rowCount||undefined,
    'an unchanged historical issue never received its version',6000);
  assert.deepEqual((await f.rows()).map(row=>row.id),[original!.id]);
});

test('a failure after creating project settings rolls back the project, global field, release, status and sprint',async t=>{
  const source=Object.assign(new PassSource(1),{environment:async()=>({
    fields:[{id:'f',name:'Dispatch verification',kind:'text' as const,global:true}],
    statuses:[{id:'custom',name:'Warehouse inspection',category:'in-progress' as const}],
    versions:[{id:'v',name:'Warehouse release',archived:false,released:true}],
    sprints:[{id:'s',name:'Warehouse iteration',state:'future' as const}],
  })});
  const f=await passFixture(t,source);
  await f.db.pool.query(`CREATE FUNCTION fail_final_catalogue() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'failure after all settings were written'; END $$;
    CREATE TRIGGER reject_complete_catalogue BEFORE UPDATE OF environment ON peer_project_passes
    FOR EACH ROW EXECUTE FUNCTION fail_final_catalogue()`);
  const result=await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{types:{},statuses:{},priorities:{},people:{}}});
  assert.equal(result.status,500);
  const {rows:[row]}=await f.db.pool.query(`SELECT EXISTS(SELECT FROM projects WHERE key='SHOP') AS project,
    EXISTS(SELECT FROM customfield_definitions WHERE name='Dispatch verification') AS field,
    EXISTS(SELECT FROM issue_statuses WHERE name='Warehouse inspection') AS status,
    EXISTS(SELECT FROM release_versions WHERE name='Warehouse release') AS version,
    EXISTS(SELECT FROM board_sprints WHERE name='Warehouse iteration') AS sprint`);
  assert.deepEqual(row,{project:false,field:false,status:false,version:false,sprint:false});
});

test('an existing project can map a newly advertised field to a local field and backfill the same issue',async t=>{
  const field={id:'bay',name:'Bay',kind:'text' as const,global:false};
  let advertised=false;
  const source=Object.assign(new PassSource(1),{environment:async()=>({fields:advertised?[field]:[]})});
  const base=source.issue;source.issue=n=>({...base(n),environment:{fields:{bay:'Dock C'}}});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const [issue]=await f.rows(),projectId=(await f.status())!.projectId;
  const local=await f.request(f.admin,'/projects/'+projectId+'/custom-fields','POST',{name:'Manifest bay',kind:'text'});
  assert.equal(local.status,201);
  const localId=(await local.json() as {id:string}).id;
  advertised=true;
  const preview=await (await f.request(f.admin,f.path+'/preview','POST',f.selection)).json();
  assert.equal(preview.keyOccupied,false);
  assert.ok(preview.fields[0].compatible.includes(localId));
  const result=await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,mapping:{types:{},statuses:{},priorities:{},people:{},fields:{bay:localId}}});
  assert.equal(result.status,200,await result.text());
  const stale=await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,
    mapping:{types:{},statuses:{},priorities:{},people:{},fields:{bay:'skip'}}});
  assert.equal(stale.status,409);
  await until(async()=>!!(await f.db.pool.query('SELECT FROM customfield_values WHERE issue_id=$1 AND field_id=$2 AND text_value=$3',
    [issue!.id,localId,'Dock C'])).rowCount||undefined,'the remapped value did not arrive',15_000);
  assert.deepEqual((await f.rows()).map(r=>r.id),[issue!.id]);
});

test('legacy project administrators can map a missing global type before catch-up',async t=>{
  const source=new PassSource(1),f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const extra={id:'warehouse-return',name:'Warehouse return'};
  Object.assign(source,{environment:async()=>({types:[extra]})});
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  const preview=await (await f.request(f.admin,f.path+'/preview','POST',f.selection)).json();
  assert.equal(preview.options.types.find((r:{id:string})=>r.id===extra.id)?.requiresMapping,true);
  await f.wake();
  await until(async()=>!!(await f.status())?.problems.some(r=>r.reason==='unmapped')||undefined,'missing type was not reported',8000);
  assert.equal((await f.status())?.state,'running');
  assert.equal((await f.db.pool.query('SELECT FROM issue_type_catalogue WHERE name=$1',[extra.name])).rowCount,0);
});

test('a type installed in a legacy company project follows its source rename',async t=>{
  const source=new PassSource(1),f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const extra={id:'warehouse-return',name:'Warehouse return'};
  Object.assign(source,{environment:async()=>({types:[extra]})});
  await f.wake();
  const catalog=async(name:string)=>(await f.db.pool.query<{id:string}>('SELECT id FROM issue_type_catalogue WHERE name=$1 AND team_project_id IS NULL',[name])).rows[0];
  const initial=await until(()=>catalog(extra.name),'legacy project did not install the new type');
  extra.name='Warehouse inspection';
  await f.phase('changes');await f.wake();
  const renamed=await until(()=>catalog(extra.name),'legacy project did not refresh the existing type');
  assert.equal(renamed.id,initial.id);
});

test('an unavailable issue page cannot partially publish its changed project environment',async t=>{
  const originalIssue=new PassSource(1).issue;
  const type={id:'return',name:'Intake'},status={id:'inspect',name:'Inspect goods',category:'in-progress' as const};
  const field={id:'dock',name:'Receiving dock',global:false,kind:'text' as const};
  const sprint={id:'s',name:'Receipt cycle',state:'future' as const};
  const version={id:'v',name:'Shipping cycle',released:true,archived:false},component={id:'c',name:'Dispatch'};
  const data={rank:'a',fields:{dock:'C'},components:['c'],fixVersions:['v'],sprints:['s']};
  let recorded='Before unloading',catalogueRead=false;
  const source=Object.assign(new PassSource(1),{environment:async()=>{
    catalogueRead=true;
    return {types:[type],statuses:[status],fields:[field],versions:[version],components:[component],sprints:[sprint]};
  },issue:(n:number)=>({...originalIssue(n),type,status,environment:data}),
    history:async()=>({items:[{id:'revision',issueId:'30001',author:null,created:'2018-01-03T00:00:00Z',
      changes:[{field:'title',from:null,to:recorded}]}],next:null})});
  const f=await passFixture(t,source);
  await f.start();await f.idle();
  const read=async()=>(await f.db.pool.query(`SELECT t.name AS type,s.name AS status,cf.name AS field,v.text_value AS value,
    b.name AS sprint,r.source_rank AS rank,rv.name AS version,c.name AS component,h.new_value AS history
    FROM issues i JOIN peer_sync_bindings p ON p.issue_id=i.id JOIN issue_types t ON t.id=i.type_id
    JOIN issue_statuses s ON s.id=i.status_id JOIN customfield_values v ON v.issue_id=i.id
    JOIN customfield_definitions cf ON cf.id=v.field_id JOIN board_sprints b ON b.id=i.board_sprint_id
    JOIN peer_project_rank_positions r ON r.issue_id=i.id JOIN issue_components ic ON ic.issue_id=i.id
    JOIN project_components c ON c.id=ic.component_id JOIN release_issue_versions iv ON iv.issue_id=i.id
    JOIN release_versions rv ON rv.id=iv.version_id JOIN issue_history h ON h.issue_id=i.id
    WHERE h.created_at='2018-01-03T00:00:00Z'`)).rows[0];
  const before=await until(read,'initial environment or historical revision is missing');
  assert.deepEqual(before,{type:type.name,status:status.name,field:field.name,value:'C',sprint:sprint.name,
    rank:'a',version:version.name,component:component.name,history:recorded});
  catalogueRead=false;
  source.before=async operation=>{
    if (operation==='changes' && catalogueRead) throw new SourceFailure('retry',60_000);
  };
  type.name='Return intake';status.name='Review goods';field.name='Destination dock';
  data.fields.dock='D';data.rank='z';sprint.name='New receipt cycle';version.name='New shipping cycle';component.name='Receiving';recorded='After unloading';
  source.changeItems=[source.issue(1)];
  await f.wake();
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'source outage was not observed');
  assert.equal(catalogueRead,true);
  assert.deepEqual(await read(),before);
  source.before=async()=>{};await f.wake();
  const after=await until(async()=>{const row=await read();return row?.history===recorded?row:undefined;},'catch-up did not publish the revised history');
  assert.deepEqual(after,{type:type.name,status:status.name,field:field.name,value:'D',sprint:sprint.name,
    rank:'z',version:version.name,component:component.name,history:recorded});
});
