import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {reconcileProjectVisibility} from '../src/modules/peer-sync/project-visibility';
import {response} from './issues-fixture';
import {until} from './fixtures/webhooks';

async function fixture(t:Parameters<typeof passFixture>[0],details=false) {
  const source=new PassSource(2),issue=sourceIssue(1);
  source.withDetails=details;
  source.detailsByKind.comment=[{kind:'comment',id:'81',created:issue.created,updated:issue.updated,author:null,
    restricted:false,body:{text:'Packing list',warnings:[]}}];
  const f=await passFixture(t,source);
  const projectId=(await f.start()).pass!.projectId;
  const {site_id:siteId}=await f.idle();
  const [parent,other]=await f.rows();
  const observe=(availability:'restricted'|'available')=>f.db.transaction(tx=>reconcileProjectVisibility(tx,{siteId,projectId},[{...issue,availability}]));
  return {...f,projectId,parent:parent!,other:other!,observe};
}

test('releasing an imported issue with existing receipts requires a fresh audience decision',async t=>{
  const f=await fixture(t,true);
  await f.observe('restricted');
  const readLevel=async()=>(await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[f.parent.id])).rows[0].security_level_id;
  const level=await readLevel();
  assert.ok(level);
  await f.observe('available');
  assert.equal(await readLevel(),level,'release must preserve the managed level until the audience check commits');
});

test('subtask placement and release keep the inherited level in sync with its current parent',async t=>{
  const f=await fixture(t);
  const type=(await f.db.pool.query('SELECT id FROM issue_types WHERE project_id=$1 AND subtask AND available',[f.projectId])).rows[0].id;
  await f.observe('restricted');
  const child=await response<{id:string;key:string}>(await f.request(f.admin,'/projects/'+f.projectId+'/issues','POST',
    {title:'Pack shipment',typeId:type,parentId:f.parent.id}),201);
  const level=async(id:string)=>(await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[id])).rows[0].security_level_id;
  assert.ok(await level(f.parent.id));
  assert.equal(await level(child.id),await level(f.parent.id));
  await f.observe('available');
  assert.equal(await level(child.id),null,'release must restore a child created during the hold');
  assert.equal((await f.request(f.admin,'/issues/'+child.key+'/security','PUT',{levelId:null})).status,204);
  await f.observe('restricted');
  for (const parent of [f.other,f.parent,f.other]) {
    await response(await f.request(f.admin,'/issues/'+child.key,'PATCH',{parentId:parent.id}),200);
    assert.equal(await level(child.id),await level(parent.id));
  }
  const standard=(await f.db.pool.query('SELECT type_id FROM issues WHERE id=$1',[f.other.id])).rows[0].type_id;
  await response(await f.request(f.admin,'/issues/'+child.key,'PATCH',{parentId:f.parent.id}),200);
  await response(await f.request(f.admin,'/issues/'+child.key,'PATCH',{typeId:standard,parentId:null}),200);
  assert.equal(await level(child.id),null);
  await response(await f.request(f.admin,'/issues/'+child.key,'PATCH',{typeId:type,parentId:f.parent.id}),200);
  assert.equal(await level(child.id),await level(f.parent.id));
  await f.observe('available');
  assert.equal(await level(child.id),null);
});

test('a later restriction invalidates the first in-flight audience decision',async t=>{
  const f=await fixture(t,true);
  let checked=0;
  let resume!:()=>void;
  const wait=new Promise<void>(resolve=>{resume=resolve;});
  let resumeCurrent!:()=>void;
  const waitCurrent=new Promise<void>(resolve=>{resumeCurrent=resolve;});
  Object.assign(f.source,{publicComments:async(ids:string[])=>{
    if (++checked===1) {await wait;return new Set(ids);}
    await waitCurrent;
    return new Set();
  }});
  await f.observe('restricted');
  await f.observe('available');
  await f.wake();
  try {
    await until(async()=>checked===1||undefined,'first audience decision started');
    await f.observe('restricted');
    await f.observe('available');
    resume();
    await until(async()=>checked>=2||undefined,'replacement generation started');
    const {rows:[row]}=await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[f.parent.id]);
    assert.ok(row.security_level_id,'the older receipt must not release the issue');
  } finally {resume();resumeCurrent();}
  await until(async()=>(await f.db.pool.query('SELECT FROM issues WHERE id=$1 AND security_level_id IS NULL',[f.parent.id])).rowCount||undefined,'release committed');
  assert.equal((await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment' AND remote_id='81'")).rowCount,0);
});

test('queued upgrade restores a legacy inherited level without a hold receipt',async t=>{
  const f=await fixture(t);
  const type=(await f.db.pool.query('SELECT id FROM issue_types WHERE project_id=$1 AND subtask AND available',[f.projectId])).rows[0].id;
  await f.observe('restricted');
  const child=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.projectId+'/issues','POST',
    {title:'Legacy shipment',typeId:type,parentId:f.parent.id}),201);
  const {rows:[held]}=await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[child.id]);
  await f.observe('available');
  await f.db.transaction(async tx=>{
    await tx.client.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[child.id,held.security_level_id]);
    await tx.client.query('INSERT INTO peer_project_subtask_repairs(issue_id) VALUES($1)',[child.id]);
  });
  await until(async()=>(await f.db.pool.query(`SELECT FROM issues i WHERE i.id=$1 AND i.security_level_id IS NULL
    AND NOT EXISTS(SELECT FROM peer_project_subtask_repairs q WHERE q.issue_id=i.id)`,[child.id])).rowCount||undefined,'legacy placement repaired');
});

test('upgrade clears a level inherited by a former subtask and preserves a task’s own level',async t=>{
  const f=await fixture(t);
  await f.control('pause');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.projectId,f.viewer.id]);
  const {rows:[types]}=await f.db.pool.query<{task:string;subtask:string}>(`
    SELECT i.type_id AS task,(SELECT id FROM issue_types WHERE project_id=i.project_id AND subtask AND available) AS subtask
    FROM issues i WHERE i.id=$1`,[f.parent.id]);
  await f.observe('restricted');
  const {rows:[held]}=await f.db.pool.query<{level:string}>(
    'SELECT security_level_id AS level FROM issues WHERE id=$1',[f.parent.id]);
  const created=await response<{id:string;key:string}>(await f.request(f.admin,'/projects/'+f.projectId+'/issues','POST',
    {title:'Check shipment labels',typeId:types!.subtask,parentId:f.parent.id}),201);
  const copy=await response<{id:string;key:string}>(await f.request(f.admin,'/issues/SHOP-1/clone','POST',{}),201);
  await response(await f.request(f.admin,'/issues/'+copy.key,'PATCH',{typeId:types!.subtask,parentId:f.parent.id}),200);
  for (const issue of [created,copy])
    await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{typeId:types!.task,parentId:null}),200);

  // Restore the old conversion result; the actual API wrote both placement histories.
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=ANY($1)',[[created.id,copy.id],held!.level]);
  const http=(user:typeof f.viewer,key:string)=>f.request(user,'/issues/'+key);
  for (const issue of [created,copy]) assert.equal((await http(f.viewer,issue.key)).status,404);
  const migration=await readFile(resolve(__dirname,'../migrations/peer-sync/4445_peer_sync_former_subtask_levels.sql'),'utf8');
  await f.db.pool.query(migration);
  await until(async()=>(await f.db.pool.query('SELECT FROM peer_project_subtask_repairs')).rowCount===0||undefined,
    'former subtask repair queue drained');
  assert.equal((await http(f.viewer,created.key)).status,200);
  await f.observe('available');
  for (const key of [copy.key,created.key]) assert.equal((await http(f.admin,key)).status,200);
  assert.equal((await http(f.viewer,copy.key)).status,404);
  assert.equal((await http(f.viewer,created.key)).status,200);
});

test('moving an inherited subtask to another project uses the destination parent level',async t=>{
  const f=await fixture(t);
  const target=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Destination shipment'}),201);
  const subtask=async(project:string)=>(await f.db.pool.query('SELECT id FROM issue_types WHERE project_id=$1 AND subtask AND available',[project])).rows[0].id;
  await f.observe('restricted');
  const child=await response<{id:string;key:string}>(await f.request(f.admin,'/projects/'+f.projectId+'/issues','POST',
    {title:'Move shipment',typeId:await subtask(f.projectId),parentId:f.parent.id}),201);
  const moved=await response<{parentId:string}>(await f.request(f.admin,'/issues/'+child.key+'/move','POST',
    {projectId:f.main.id,typeId:await subtask(f.main.id),parentId:target.id}),200);
  assert.equal(moved.parentId,target.id);
  assert.equal((await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[child.id])).rows[0].security_level_id,null);
});

test('a separately held subtask inherits a parent level chosen during its hold',async t=>{
  const f=await fixture(t);
  const type=(await f.db.pool.query('SELECT id FROM issue_types WHERE project_id=$1 AND subtask AND available',[f.projectId])).rows[0].id;
  await response(await f.request(f.admin,'/issues/SHOP-2','PATCH',{typeId:type,parentId:f.parent.id}),200);
  const siteId=(await f.passRow())!.site_id;
  const observe=(availability:'restricted'|'available')=>f.db.transaction(tx=>reconcileProjectVisibility(tx,{siteId,projectId:f.projectId},
    [{id:sourceIssue(2).id,key:'SHOP-2',availability}]));
  await observe('restricted');
  const level=(await f.db.pool.query(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Shipment supervisors',ARRAY['role:admin']) RETURNING id`,[f.projectId])).rows[0].id;
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/security','PUT',{levelId:level})).status,204);
  const childLevel=async()=>(await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[f.other.id])).rows[0].security_level_id;
  assert.notEqual(await childLevel(),level);
  await observe('available');
  assert.equal(await childLevel(),level);
});

test('the recorded manager decision survives a later opening and restriction',async t=>{
  const f=await fixture(t);
  await f.observe('restricted');
  const path='/issues/SHOP-1/project-source-access';
  await response(await f.request(f.admin,path+'/keep-open','POST',{}),200);
  await f.observe('available');
  await f.observe('restricted');
  const state=await response<{keptOpen:boolean;restricted:boolean}>(await f.request(f.admin,path),200);
  assert.deepEqual([state.keptOpen,state.restricted],[true,true]);
  const {rows:[row]}=await f.db.pool.query('SELECT security_level_id FROM issues WHERE id=$1',[f.parent.id]);
  assert.equal(row.security_level_id,null);

  const issue=sourceIssue(1);
  f.source.changeItems=[{...issue,comments:1}];
  await f.wake();
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment' AND remote_id='81'")).rowCount||undefined,'new receipt imported');
  await f.control('pause');
  await f.observe('restricted');
  const held=await f.db.pool.query(`SELECT FROM peer_project_issue_access a JOIN peer_sync_bindings b ON b.id=a.binding_id
    JOIN issues i ON i.id=b.issue_id WHERE i.id=$1 AND a.kept_open AND a.releasing IS NOT NULL AND i.security_level_id IS NOT NULL`,[f.parent.id]);
  assert.equal(held.rowCount,1,'remembered issue decision still requires verification of new receipts');
});

test('keeping a restricted issue open rechecks the audience of its existing comments',async t=>{
  const f=await fixture(t,true);
  await f.observe('restricted');
  let checks=0;
  Object.assign(f.source,{
    readIssue:async()=>({...sourceIssue(1),availability:'restricted'}),
    publicComments:async()=>{checks++;return new Set<string>();},
  });
  await response(await f.request(f.admin,'/issues/SHOP-1/project-source-access/keep-open','POST',{}),200);
  await f.wake();
  const result=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query(`SELECT a.releasing,a.release_after,i.security_level_id
      FROM peer_project_issue_access a JOIN peer_sync_bindings b ON b.id=a.binding_id JOIN issues i ON i.id=b.issue_id
      WHERE i.id=$1`,[f.parent.id]);
    return !row.releasing || row.release_after ?row:undefined;
  },'manager decision processed');
  assert.equal(checks,1,'the independent comment audience must be consulted');
  assert.equal(result.security_level_id,null);
  assert.equal((await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment' AND remote_id='81'")).rowCount,0);
});

test('moving an independently held subtask preserves its project and explains the pending source restriction',async t=>{
  const f=await fixture(t);
  const target=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Destination shipment'}),201);
  const childType=async(project:string)=>(await f.db.pool.query('SELECT id FROM issue_types WHERE project_id=$1 AND subtask AND available',[project])).rows[0].id;
  await response(await f.request(f.admin,'/issues/SHOP-1','PATCH',{typeId:await childType(f.projectId),parentId:f.other.id}),200);
  await f.observe('restricted');
  const result=await f.request(f.admin,'/issues/SHOP-1/move','POST',{projectId:f.main.id,typeId:await childType(f.main.id),parentId:target.id});
  assert.equal((await response<{error:{code:string}}>(result,409)).error.code,'CONFLICT');
  assert.equal((await f.db.pool.query('SELECT project_id FROM issues WHERE id=$1 AND security_level_id IS NOT NULL',[f.parent.id])).rows[0].project_id,f.projectId);
});
