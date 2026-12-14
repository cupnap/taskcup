import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  siteProjectImportJobSchema, siteProjectStreamEndSchema, siteProjectStreamHeaderSchema,
  siteProjectStreamRecordSchema, siteProjectUploadSchema,
} from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

const route = (projectId:string) => '/projects/'+projectId+'/site-export';

test('project export advances beyond an entirely hidden page and preserves a visible parent', async t=>{
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id;
  const level = await response<{id:string}>(await f.request(f.admin,path+'/permission-levels','POST',{
    name:'Архив закрытых накладных',principals:['role:viewer'],
  }),201);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,security_level_id)
    SELECT $1,n,'Закрытая накладная № '||n,t.id,s.id,p.id,$2,$3
    FROM generate_series(1,500) n JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,[f.main.id,f.admin.id,level.id]);
  await f.db.pool.query('UPDATE issue_counters SET last_number=500 WHERE project_id=$1',[f.main.id]);
  const parent = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверка отправки'}),201);
  const {rows:[subtask]} = await f.db.pool.query<{id:string}>('SELECT id FROM issue_types WHERE project_id=$1 AND subtask',[f.main.id]);
  assert.ok(subtask);
  await response(await f.request(f.admin,f.list,'POST',{title:'Проверить накладную',typeId:subtask.id,parentId:parent.id}),201);
  const archive = await f.request(f.admin,route(f.main.id)+'/archive?mode=project');
  assert.equal(archive.status,200);
  const lines = (await archive.text()).trimEnd().split('\n').map(line=>JSON.parse(line) as unknown);
  siteProjectStreamHeaderSchema.parse(lines.shift());
  siteProjectStreamEndSchema.parse(lines.pop());
  const exported = lines.map(record=>siteProjectStreamRecordSchema.parse(record)).filter(record=>record.kind==='issue');
  assert.deepEqual(exported.map(record=>[record.data.number,record.data.parentNumber]),[[501,null],[502,501]]);
});

test('project streams restore visible cross-project links in both directions', async t=>{
  const f = await issueFixture(t);
  const other = await f.project('DEPOT',f.member);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[other.id,f.admin.id]);
  const local = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверить накладную'}),201);
  const createOther = async (title:string) => response<{id:string;key:string}>(
    await f.request(f.member,'/projects/'+other.id+'/issues','POST',{title}),201);
  const [outgoing,incoming,hidden,revoked] = await Promise.all([
    createOther('Проверить вес'),createOther('Записать номер'),createOther('Закрытая поставка'),createOther('Поставка с ограничением'),
  ]);
  const level = await response<{id:string}>(await f.request(f.member,'/projects/'+other.id+'/permission-levels','POST',{
    name:'Только склад',principals:['role:admin'],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[hidden.id,level.id]);
  await f.db.pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
    VALUES($1,$2,'blocks'),($3,$1,'blocks'),($1,$4,'blocks'),($1,$5,'blocks')`,
  [local.id,outgoing.id,incoming.id,hidden.id,revoked.id]);
  const archive = await f.request(f.admin,route(f.main.id)+'/archive?mode=project&stream=true');
  assert.equal(archive.status,200);
  const records = (await archive.text()).trimEnd().split('\n').map(line=>JSON.parse(line) as unknown);
  const header = siteProjectStreamHeaderSchema.parse(records.shift());
  const end = siteProjectStreamEndSchema.parse(records.pop());
  const content = records.map(row=>siteProjectStreamRecordSchema.parse(row));
  const external = content.filter(({kind})=>kind==='link').map(({data})=>data.externalKey);
  assert.deepEqual(external.sort(),[outgoing.key,incoming.key,revoked.key].sort());
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[revoked.id,level.id]);

  const target = await f.project('COPYDEPOT');
  const path = route(target.id);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  const upload = siteProjectUploadSchema.parse(await response(await f.request(f.admin,path+'/uploads','POST',{revision,header}),201));
  const base = path+'/uploads/'+upload.id;
  await response(await f.request(f.admin,base,'PUT',{offset:0,records:content}),200);
  const job = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,base+'/import','POST',end),202));
  for (let attempt=0;;attempt++) {
    const current = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,path+'/imports/'+job.id),200));
    if (current.state==='completed') break;
    assert.notEqual(current.state,'failed',current.errorCode ?? '');
    assert.ok(attempt<100,'Import exceeded the test deadline');
    await delay(100);
  }
  const {rows:restored} = await f.db.pool.query(`
    SELECT l.source_id AS source,l.target_id AS target,i.id AS imported
    FROM issues i JOIN issue_links l ON i.id IN (l.source_id,l.target_id)
    WHERE i.project_id=$1 ORDER BY l.source_id=i.id DESC`,[target.id]);
  assert.equal(restored.length,2);
  assert.deepEqual(restored.map(({source,target,imported})=>[source===imported,target===imported,source===imported ? target : source]),
    [[true,false,outgoing.id],[false,true,incoming.id]]);
});
