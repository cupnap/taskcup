import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {created,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';
import type {ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';

test('a mapped historical author keeps attribution when the assignee cannot access the new private project',async t=>{
  const source=new PassSource(1),writer={id:'planner',name:'Планировщик',active:true};
  source.issue=n=>({...sourceIssue(n),author:writer,assignee:writer});
  const f=await passFixture(t,source);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.ok(preview.targets.people.some(p=>p.id===f.member.id));
  const types=Object.fromEntries(preview.options.types.map(x=>[x.id,x.suggested??preview.targets.types[0]!.id]));
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{types,statuses:Object.fromEntries(preview.options.statuses.map(s=>[s.id,s.suggested??preview.targets.statuses[0]!.id])),priorities:{},people:{planner:f.member.id}}}),200);
  const pass=await f.phase('changes');
  const {rows:[row]}=await f.db.pool.query(`SELECT i.author_id,i.assignee_id,v.source_assignee->>'id' AS remote FROM peer_sync_bindings b
    JOIN issues i ON i.id=b.issue_id JOIN peer_project_issue_versions v ON v.binding_id=b.id WHERE b.site_id=$1`,[pass.site_id]);
  assert.deepEqual(row,{author_id:f.member.id,assignee_id:null,remote:writer.id});
  assert.ok((await f.status())?.problems.some(p=>p.reason==='unmapped'));
  const project=(await f.status())!.projectId;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[project,f.member.id]);
  source.changeItems=[source.issue(1)];
  await f.wake();
  await until(async()=>(await f.db.pool.query('SELECT FROM issues WHERE project_id=$1 AND assignee_id=$2',[project,f.member.id])).rowCount||undefined,
    'the next read must apply the mapping once the local assignee is eligible',12000);
});

async function matchable(t:TestContext) {
  const source=new PassSource(2),f=await passFixture(t,source);
  const {rows:[admin]}=await f.db.pool.query<{id:string;email:string}>('SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  const person={id:'planner',name:'Планировщик',email:admin!.email.toUpperCase(),active:true};
  source.issue=n=>({...sourceIssue(n),author:person,assignee:person});
  const assigned=async()=>(await f.db.pool.query<{author:string;assignee:string|null}>(`SELECT i.author_id AS author,i.assignee_id AS assignee
    FROM peer_project_passes p JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN issues i ON i.id=b.issue_id
    WHERE p.source_site_id=$1 ORDER BY b.remote_id`,[f.site.id])).rows;
  const begin=async(people:Partial<ProjectSyncMapping>)=>{
    const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
    assert.equal(preview.options.people.find(option=>option.id===person.id)?.suggested,f.admin.id);
    const types=Object.fromEntries(preview.options.types.map(x=>[x.id,x.suggested??preview.targets.types[0]!.id]));
    const statuses=Object.fromEntries(preview.options.statuses.map(s=>[s.id,s.suggested??preview.targets.statuses[0]!.id]));
    await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{types,statuses,priorities:{},people:{},...people}}),200);
    return f.idle();
  };
  return {f,source,person,assigned,begin};
}

test('a person with the address of a Taskcup account is matched during the transfer',async t=>{
  const {f,person,assigned,begin}=await matchable(t);
  f.source.withDetails=true;
  f.source.detailsByKind.comment=[{id:'c1',kind:'comment',author:person,created,updated:created,restricted:false,body:{text:'Принято',warnings:[]}}];
  const pass=await begin({});
  assert.deepEqual(await assigned(),Array.from({length:2},()=>({author:f.admin.id,assignee:f.admin.id})));
  const {rows}=await f.db.pool.query('SELECT c.author_id FROM issue_comments c JOIN peer_sync_bindings b ON b.issue_id=c.issue_id WHERE b.site_id=$1',[pass.site_id]);
  assert.deepEqual(rows,[{author_id:f.admin.id}]);
});

test('a person the user left external stays external, also after the settings are saved again',async t=>{
  const {f,source,person,assigned,begin}=await matchable(t);
  const external=async()=>(await assigned()).every(row=>row.assignee===null && row.author!==f.admin.id);
  const pass=await begin({externalPeople:[person.id]});
  assert.ok(await external());
  const {rows}=await f.db.pool.query("SELECT remote_id AS id,lost_values AS values FROM peer_project_reports WHERE site_id=$1 AND reason='unmapped' ORDER BY 1",[pass.site_id]);
  assert.deepEqual(rows,[1,2].map(n=>({id:sourceIssue(n).id,values:[person.name]})));
  const settings=async()=>response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  const save=async(people:Record<string,string>)=>{
    const shown=await settings(),{rows:[row]}=await f.db.pool.query<{mapping:ProjectSyncMapping}>('SELECT mapping FROM peer_project_passes WHERE site_id=$1',[pass.site_id]);
    assert.equal(shown.options.people.find(option=>option.id===person.id)?.suggested,null);
    const {externalPeople:_,...mapping}=row!.mapping;
    await response(await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:shown.mappingRevision,mapping:{...mapping,people}}),200);
  };
  source.issue=n=>({...sourceIssue(n),title:'Изменено '+n,author:person,assignee:person});
  await save({});
  await until(async()=>(await f.rows()).every(row=>row.title.startsWith('Изменено'))||undefined,'the new titles did not arrive');
  assert.ok(await external());
  await save({[person.id]:f.admin.id});
  await until(async()=>(await assigned()).every(row=>row.assignee===f.admin.id)||undefined,'the new choice was not applied');
  const {rowCount}=await f.db.pool.query("SELECT FROM peer_project_reports WHERE site_id=$1 AND reason='unmapped'",[pass.site_id]);
  assert.equal(rowCount,0);
});

test('a transfer begun by an earlier version keeps external the people who had an account then',async t=>{
  const {f,person,begin}=await matchable(t);
  const pass=await begin({externalPeople:[person.id]});
  const mapping=async()=>(await f.db.pool.query<{mapping:ProjectSyncMapping}>('SELECT mapping FROM peer_project_passes WHERE site_id=$1',[pass.site_id])).rows[0]!.mapping;
  await f.db.pool.query("UPDATE peer_project_passes SET mapping=mapping-'externalPeople'");
  const migration=await readFile(join(__dirname,'../migrations/peer-sync/4624_peer_sync_external_people.sql'),'utf8');
  await f.db.pool.query(migration);
  assert.deepEqual((await mapping()).externalPeople,[person.id]);
  await f.db.pool.query("UPDATE peer_project_passes SET mapping=jsonb_set(mapping-'externalPeople','{people}',$1)",[{[person.id]:f.admin.id}]);
  await f.db.pool.query(migration);
  assert.equal((await mapping()).externalPeople,undefined);
});

test('a person is matched only with an account of the project the transfer writes to',async t=>{
  const source=new PassSource(1),f=await passFixture(t,source);
  const {rows:[member]}=await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  const clerk={id:'clerk',name:'Кладовщик',email:member!.email,active:true};
  source.issue=n=>({...sourceIssue(n),author:clerk,assignee:clerk});
  await f.start();
  const pass=await f.idle();
  const {rows:[row]}=await f.db.pool.query<{author:string;people:Record<string,string>}>(`SELECT i.author_id AS author,p.mapping->'people' AS people
    FROM peer_project_passes p JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN issues i ON i.id=b.issue_id WHERE p.site_id=$1`,[pass.site_id]);
  assert.deepEqual(row!.people,{},'the member of the connection project has no access to the new project');
  assert.notEqual(row!.author,f.member.id);
});

test('people an earlier version left external stay so after the upgrade, until the settings are saved again',async t=>{
  const source=new PassSource(1),f=await passFixture(t,source);
  const {rows:[admin]}=await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.admin.id]);
  const person=(id:string,name:string)=>({id,name,email:admin!.email,active:true});
  const comment=(id:string,author:ReturnType<typeof person>,text:string)=>
    ({id,kind:'comment' as const,author,created,updated:created,restricted:false,body:{text,warnings:[]}});
  await f.start();
  const pass=await f.idle();
  const migration=await readFile(join(__dirname,'../migrations/peer-sync/4624_peer_sync_external_people.sql'),'utf8');
  // The pass as 1.3.0 left it, upgraded: its preview showed the commenter, and the user did not choose the account.
  await f.db.pool.query("BEGIN; ALTER TABLE peer_project_passes DROP COLUMN IF EXISTS match_people; UPDATE peer_project_passes SET mapping=mapping-'externalPeople';\n"+migration+'\nCOMMIT');
  const authorOf=async(text:string)=>until(async()=>(await f.db.pool.query<{author:string}>(`SELECT c.author_id AS author FROM issue_comments c
    JOIN peer_sync_bindings b ON b.issue_id=c.issue_id WHERE b.site_id=$1 AND c.body=$2`,[pass.site_id,text])).rows[0]?.author,text+' did not arrive',12000);
  source.withDetails=true;
  const arrive=async(items:ReturnType<typeof comment>[],stamp:string)=>{
    source.detailsByKind.comment=items;
    source.changeItems=[{...sourceIssue(1),comments:items.length,updated:stamp}];
    await f.wake();
  };
  const reviewer=comment('c1',person('reviewer','Ревьюер'),'Принято');
  await arrive([reviewer],'2024-01-03T08:13:00.000Z');
  assert.notEqual(await authorOf('Принято'),f.admin.id);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  const {rows:[row]}=await f.db.pool.query<{mapping:ProjectSyncMapping}>('SELECT mapping FROM peer_project_passes WHERE site_id=$1',[pass.site_id]);
  await response(await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,
    mapping:{...row!.mapping,externalPeople:['reviewer']}}),200);
  await f.idle();
  await arrive([reviewer,comment('c2',person('auditor','Аудитор'),'Проверено')],'2024-01-04T08:13:00.000Z');
  assert.equal(await authorOf('Проверено'),f.admin.id,'saved by this version, the settings match a new person by address');
  assert.notEqual(await authorOf('Принято'),f.admin.id);
  // A replica of the earlier release saves the settings during the upgrade, without the choices it does not know.
  await f.db.pool.query("UPDATE peer_project_passes SET mapping=mapping-'externalPeople' WHERE site_id=$1",[pass.site_id]);
  await arrive([reviewer,comment('c2',person('auditor','Аудитор'),'Проверено'),comment('c3',person('keeper','Кладовщик'),'Сложено')],'2024-01-05T08:13:00.000Z');
  assert.notEqual(await authorOf('Сложено'),f.admin.id,'settings the earlier release saved match nobody by address');
});
