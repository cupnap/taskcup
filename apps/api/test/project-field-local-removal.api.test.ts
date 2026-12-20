import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CustomFieldDefinition,Issue} from '@taskcup/shared';
import {withdrawProjectFields} from '../src/modules/customfields';
import {closureFixture,optional,required} from './fixtures/project-field-closure';
import {project} from './fixtures/project-source-github';
import {later,next} from './fixtures/project-sync-github';
import {publicTransfer} from './fixtures/project-sync-github-public';
import type {sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

async function fixture(t:Parameters<typeof closureFixture>[0]) {
  const f=await closureFixture(t);
  const {rows:[row]}=await f.db.pool.query<{project:string;net:string}>(`SELECT s.project_id AS project,r.local_id AS net FROM peer_project_environment_refs r
    JOIN peer_sites s ON s.id=r.site_id WHERE r.remote_id='net'`);
  const {project:projectId,net}=row!,path='/projects/'+projectId+'/custom-fields';
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer') ON CONFLICT DO NOTHING",[projectId,f.viewer.id]);
  const remove=async()=>{
    const reply=await f.request(f.admin,path+'/'+net+'?confirm=true','DELETE');
    assert.ok(reply.ok,await reply.text());
    await until(async()=>!(await f.db.pool.query('SELECT FROM customfield_definitions WHERE id=$1',[net])).rowCount||undefined,'the field was not deleted');
  };
  const listed=async()=>(await response<{items:CustomFieldDefinition[]}>(await f.request(f.admin,path+'?manage=true'),200)).items.find(({id})=>id===net);
  const seen=async()=>((await response<Issue>(await f.request(f.viewer,'/issues/SHOP-1'),200)).extensions?.customFields as Record<string,unknown>|undefined)?.[net];
  const showAgain=(who=f.admin)=>f.request(who,path+'/'+net+'/show-again','POST');
  const closeNet=async()=>{f.state.environment={fields:[{...optional,readable:false},required]};await f.round();};
  const onlySource=()=>f.db.pool.query("UPDATE customfield_values SET value='12.5',number_value=12.5 WHERE value='99' AND field_id=$1",[net]);
  return {...f,projectId,net,remove,listed,seen,showAgain,closeNet,onlySource};
}

for (const [name,explicit] of [['closes',true],['no longer lists',false]] as const) test('a field deleted in Taskcup does not stop the transfer when the source '+name+' it',async t=>{
  const f=await fixture(t);
  await f.remove();
  await f.round();
  f.state.environment={fields:explicit?[{...optional,readable:false},required]:[required]};
  if (!explicit) f.source.issue=number=>f.answer(number,{fields:{gross:14}}) as ReturnType<typeof sourceIssue>;
  for (const hours of [1,25]) {await f.round();await f.later(hours);}
  f.source.changeItems=[f.answer(1,{fields:{gross:15}},'Поставка задержана')];
  await f.round();
  const {rows:[pass]}=await f.db.pool.query('SELECT failures,last_problem FROM peer_project_passes');
  assert.deepEqual([pass,(await f.rows())[0]!.title],[{failures:0,last_problem:null},'Поставка задержана']);
});

test('a field deleted in Taskcup does not stop the transfer when a new issue arrives after the source left the field out',async t=>{
  const f=await fixture(t);
  await f.db.pool.query('UPDATE customfield_definitions SET required=false');
  await f.remove();
  await f.round();
  f.state.environment={fields:[required]};
  await f.round();
  f.source.changeItems=[f.answer(3,{fields:{gross:15}},'Поставка с нового склада')];
  await f.round();
  const {rows:[pass]}=await f.db.pool.query('SELECT failures,last_problem FROM peer_project_passes');
  const {rows:rejected}=await f.db.pool.query("SELECT remote_id FROM peer_project_reports WHERE reason='invalid-record'");
  assert.deepEqual([pass,(await f.rows()).map(row=>row.title),(await f.cells())['3:gross'],rejected],
    [{failures:0,last_problem:null},['Поставка 1','Поставка 2','Поставка с нового склада'],15,[]]);
});

test('a field deleted while its values are leaving does not stop the transfer',async t=>{
  const f=await fixture(t);
  await f.closeNet();
  await f.db.pool.query("UPDATE peer_project_environment_refs SET absence='withdrawing' WHERE remote_id='net'");
  await f.db.pool.query('DELETE FROM customfield_definitions WHERE id=$1',[f.net]);
  f.source.changeItems=[f.answer(1,{fields:{gross:15}},'Поставка задержана')];
  await f.round();
  assert.deepEqual((await f.db.pool.query("SELECT p.failures,r.absence FROM peer_project_passes p JOIN peer_project_environment_refs r USING(site_id) WHERE r.remote_id='net'")).rows,
    [{failures:0,absence:'withdrawn'}]);
  assert.equal((await f.rows())[0]!.title,'Поставка задержана');
});

test('a sprint and an option deleted in Taskcup do not stop the transfer when the source closes their fields',async t=>{
  const {result,state,row,exposed}=await publicTransfer(t),{f,projectId}=result;
  const sprint=await row<{id:string}>("SELECT id FROM board_sprints WHERE project_id=$1 AND name='Audit window'",projectId);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=NULL WHERE board_sprint_id=$1',[sprint.id]);
  await f.db.pool.query('UPDATE board_sprints SET deleted_at=clock_timestamp() WHERE id=$1',[sprint.id]);
  const risk=await row<{id:string}>("SELECT id FROM customfield_definitions WHERE owner_project_id=$1 AND name='Roadmap: Risk'",projectId);
  await f.db.pool.query('DELETE FROM customfield_values WHERE field_id=$1',[risk.id]);
  await f.db.pool.query("UPDATE customfield_definitions SET options='[]' WHERE id=$1",[risk.id]);
  state.boards[0]!.public=false;
  await next(result);await later(result);await next(result);await later(result,25);await next(result);
  assert.deepEqual(await exposed(/Seal checked|Rollout window|Audit window/u),[]);
  const draft=state.drafts.find(({number})=>number===2)!;
  Object.assign(draft,{updated:new Date().toISOString().replace(/\.\d{3}Z$/u,'Z'),title:'Delivery is late'});
  await next(result);
  const {rows:[pass]}=await f.db.pool.query('SELECT failures FROM peer_project_passes');
  assert.deepEqual([pass,(await row<{title:string}>('SELECT title FROM issues WHERE project_id=$1 AND number=2',projectId)).title],[{failures:0},'Delivery is late']);
});

test('the name of a hidden sprint leaves the history of an issue somebody took out of it, and returns with the sprint',async t=>{
  const {result,state,exposed,row}=await publicTransfer(t),{f,projectId}=result,key=project.key+'-2';
  const {board,version,issue}=await row<{board:string;version:number;issue:string}>(`SELECT b.id AS board,b.version,i.id AS issue FROM issues i
    JOIN board_sprints s ON s.id=i.board_sprint_id JOIN boards b ON b.id=s.board_id WHERE i.project_id=$1 AND i.number=2`,projectId);
  await response(await f.request(f.admin,'/boards/'+board+'/move','POST',{version,issueIds:[issue],sprintId:null}),200);
  const named=async()=>/Rollout window/u.test(await (await f.request(f.viewer,'/issues/'+key+'/history')).text());
  assert.ok(await named());
  state.boards[0]!.public=false;
  await next(result);await later(result);await next(result);
  assert.deepEqual([await named(),await exposed(/Rollout window/u)],[false,[]]);
  state.boards[0]!.public=true;
  await next(result);
  assert.ok(await named());
});

test('a hidden field returns by hand only once no connection manages it, and the journal keeps who did it',async t=>{
  const f=await fixture(t);
  await f.onlySource();
  assert.equal((await f.listed())!.sourceClosed,undefined);
  await response(await f.showAgain(),404);
  await f.closeNet();
  assert.deepEqual((await f.listed())!.sourceClosed,{canShow:false});
  assert.equal((await response<{reason:string}>(await f.request(f.admin,'/projects/'+f.projectId+'/custom-fields/'+f.net+'/visibility?typeId='+
    (await f.db.pool.query<{id:string}>('SELECT type_id AS id FROM issues WHERE project_id=$1 LIMIT 1',[f.projectId])).rows[0]!.id),200)).reason,'source');
  const refused=await response<{error:{code:string}}>(await f.showAgain(),409);
  assert.equal(refused.error.code,'CUSTOMFIELD_SOURCE_CLOSED');
  await f.control('pause');
  assert.equal((await f.showAgain()).status,409,'a pause is not the end of a connection');
  const {rows:[site]}=await f.db.pool.query<{version:string}>('SELECT version FROM peer_sites WHERE id=$1',[f.site.id]);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/peer-sites/'+f.site.id+'?version='+site!.version,'DELETE'),204);
  assert.deepEqual([(await f.listed())!.sourceClosed,await f.seen()],[{canShow:true},undefined]);
  assert.equal((await f.showAgain(f.viewer)).status,403);
  await response(await f.showAgain(),200);
  assert.deepEqual([(await f.listed())!.sourceClosed,await f.seen()],[undefined,12.5]);
  const {rows}=await f.db.pool.query("SELECT actor_id AS actor,action,object_id AS object FROM audit_entries WHERE route LIKE '%/show-again' AND outcome='success'");
  assert.deepEqual(rows,[{actor:f.admin.id,action:'customfields.manage',object:f.net}]);
});

test('a connection disconnected from its source leaves the hidden field to the administrator',async t=>{
  const f=await fixture(t);
  await f.onlySource();
  await f.closeNet();
  await f.db.pool.query("UPDATE peer_project_passes SET state='disconnected'");
  await response(await f.showAgain(),200);
  assert.equal(await f.seen(),12.5);
});

test('an issue created in Taskcup takes the value of a shared hidden field along, and a transferred one does not',async t=>{
  const f=await fixture(t),depot=await f.project('DEPOT');
  await f.db.pool.query('UPDATE customfield_definitions SET owner_project_id=NULL WHERE id=$1',[f.net]);
  const local=await response<Issue>(await f.request(f.admin,'/projects/'+f.projectId+'/issues','POST',{title:'Местная поставка',
    extensions:{customFields:{[f.net]:5,[(await f.db.pool.query<{id:string}>("SELECT local_id AS id FROM peer_project_environment_refs WHERE remote_id='gross'")).rows[0]!.id]:6}}}),201);
  await f.db.transaction(tx=>withdrawProjectFields(tx,f.projectId,[{id:f.net,hidden:true}]));
  const {types}=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,'/projects/'+depot.id+'/issue-options'),200);
  const taken=async(key:string)=>{
    const moved=await response<Issue>(await f.request(f.admin,'/issues/'+key+'/move','POST',{projectId:depot.id,typeId:types.find(type=>!type.subtask)!.id}),200);
    return (moved.extensions?.customFields as Record<string,unknown>|undefined)?.[f.net];
  };
  assert.deepEqual([await taken(local.key),await taken('SHOP-1'),await taken('SHOP-2')],[5,undefined,99]);
});
