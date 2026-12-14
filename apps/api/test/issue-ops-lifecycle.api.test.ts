import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, Issue, IssueOptions, ReleaseVersion } from '@taskcup/shared';
import { ApiError } from '../src/core';
import { Issues } from '../src/modules/issues';
import { issueFixture, rejected, response } from './issues-fixture';

type StateItem = {id: string; key: string; title: string};
type StatePage = {items: StateItem[]; nextCursor: string | null};

test('archives a parent with subtasks, hides them from live reads and restores them together', async t => {
  const {request, admin, member, viewer, outsider, main, list, options} = await issueFixture(t);
  const {types} = await response<IssueOptions>(await request(member, options), 200);
  const parent = await response<Issue>(await request(member, list, 'POST', {title:'Сверить накладные'}), 201);
  const child = await response<Issue>(await request(member, list, 'POST', {
    title:'Проверить вечернюю смену', parentId:parent.id, typeId:types.find(type => type.subtask)!.id,
  }), 201);
  const path = '/issues/' + parent.key;
  await rejected(await request(viewer, path + '/archive', 'POST'), 403, 'FORBIDDEN');
  await rejected(await request(admin, '/issues/' + child.key + '/archive','POST'), 409, 'ISSUE_OPS_SUBTASK');
  await response(await request(admin, path + '/archive','POST'), 204);
  await rejected(await request(member, path, 'PATCH', {title:'Поздняя правка'}), 404, 'NOT_FOUND');
  assert.equal((await response<Issue>(await request(viewer, path),200)).id, parent.id);
  assert.deepEqual((await response<StatePage>(await request(viewer, list), 200)).items, []);
  assert.deepEqual((await response<StatePage>(await request(viewer, '/issues/search?q=' + parent.key), 200)).items, []);
  const archive = '/projects/' + main.id + '/issue-ops/archive';
  assert.deepEqual((await response<StatePage>(await request(viewer, archive), 200)).items.map(item => item.id), [child.id,parent.id]);
  await rejected(await request(outsider, archive), 404, 'NOT_FOUND');
  await response(await request(admin, path + '/restore-archive', 'POST'), 204);
  assert.equal((await response<StatePage>(await request(viewer, list), 200)).items.length, 2);
});

test('restores a deleted parent and its original subtasks from the trash', async t => {
  const {request, admin, viewer, main, list, options} = await issueFixture(t);
  const {types} = await response<IssueOptions>(await request(admin, options), 200);
  const parent = await response<Issue>(await request(admin, list,'POST',{title:'Проверить реестр поставок'}),201);
  const child = await response<Issue>(await request(admin, list,'POST',{
    title:'Сверить 42 накладные',parentId:parent.id,typeId:types.find(type => type.subtask)!.id,
  }),201);
  const path = '/issues/' + parent.key;
  await response(await request(admin, path, 'DELETE'), 204);
  await rejected(await request(viewer, path), 404, 'NOT_FOUND');
  const trash = '/projects/' + main.id + '/issue-ops/trash';
  await rejected(await request(viewer, trash), 403, 'FORBIDDEN');
  assert.deepEqual((await response<StatePage>(await request(admin, trash),200)).items.map(item => item.id),[child.id,parent.id]);
  await response(await request(admin, path + '/restore-trash','POST'),204);
  assert.equal((await response<Issue>(await request(viewer,'/issues/' + child.key),200)).parentId,parent.id);
});

test('description defaults follow the selected type and preserve explicit empty descriptions', async t => {
  const {request, admin, member, main, list, options} = await issueFixture(t);
  const {types} = await response<IssueOptions>(await request(member, options), 200);
  const target = types.find(type => type.isDefault)!;
  const path = '/projects/' + main.id + '/issue-ops/templates/' + target.id;
  const description = '## Приёмка\n\n- Проверить номера накладных';
  await rejected(await request(member, path,'PUT',{description}),403,'FORBIDDEN');
  await response(await request(admin,path,'PUT',{description}),200);
  assert.equal((await response<Issue>(await request(member,list,'POST',{title:'Приёмка партии'}),201)).description, description);
  assert.equal((await response<Issue>(await request(member,list,'POST',{title:'Аварийная поставка',description:''}),201)).description, '');
  assert.equal((await response<Issue>(await request(member,list,'POST',{
    title:'Расхождение накладной',typeId:types.find(type => type.id!==target.id && !type.epic && !type.subtask)!.id,
  }),201)).description, '');
  await rejected(await request(admin,path,'PUT',{description:42}),400,'INVALID_INPUT');
});

test('restricted archived and trashed keys are indistinguishable from missing keys', async t => {
  const {request,admin,viewer,db,main,list} = await issueFixture(t);
  const privateItem = await response<Issue>(await request(admin,list,'POST',{title:'Конфиденциальная сверка'}),201);
  const trashedItem = await response<Issue>(await request(admin,list,'POST',{title:'Внутренний реестр'}),201);
  const {rows:[level]} = await db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытый',ARRAY['user:' || $2::text]) RETURNING id",
    [main.id,admin.id],
  );
  await db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=ANY($2::uuid[])',[level!.id,[privateItem.id,trashedItem.id]]);
  await response(await request(admin,'/issues/' + privateItem.key + '/archive','POST'),204);
  await response(await request(admin,'/issues/' + trashedItem.key,'DELETE'),204);
  for (const [key,suffix] of [[privateItem.key,'/restore-archive'],[trashedItem.key,'/restore-trash']]) {
    const hidden = await response(await request(viewer,'/issues/' + key + suffix,'POST'),404);
    const missing = await response(await request(viewer,'/issues/SHIP-1000' + suffix,'POST'),404);
    assert.deepEqual(hidden,missing);
  }
  const archive = '/projects/' + main.id + '/issue-ops/archive';
  const exported = await request(viewer,archive + '/export');
  assert.equal(exported.status,200);
  assert.ok(!((await exported.text()).includes(privateItem.title)));
});


test('archived work items leave board cards and release counts until restored', async t => {
  const {request,admin,viewer,main,list} = await issueFixture(t);
  const project = '/projects/' + main.id;
  const versions = project + '/versions';
  const release = await response<ReleaseVersion>(await request(admin,versions,'POST',{name:'Версия для нового терминала'}),201);
  const issue = await response<Issue>(await request(admin,list,'POST',{
    title:'Проверить накладные новой версии', extensions:{fixVersions:[release.id]},
  }),201);
  const board = await response<Board>(await request(admin,project+'/boards','POST',{
    name:'Приёмка материалов',kind:'kanban',
  }),201);
  const cards = async () => (await response<StatePage>(await request(viewer,'/boards/'+board.id+'/cards'),200)).items;
  const progress = async () => (await response<ReleaseVersion>(await request(viewer,versions+'/'+release.id),200)).progress;
  assert.deepEqual((await cards()).map(({id}) => id),[issue.id]);
  assert.equal((await progress()).todo,1);
  await response(await request(admin,'/issues/'+issue.key+'/archive','POST'),204);
  assert.deepEqual(await cards(),[]);
  assert.equal((await progress()).todo,0);
  await response(await request(admin,'/issues/'+issue.key+'/restore-archive','POST'),204);
  assert.deepEqual((await cards()).map(({id}) => id),[issue.id]);
  assert.equal((await progress()).todo,1);
});

test('deleting a work item tree progresses while a different issue creation holds the project counter',async t => {
  const {request,admin,db,main,list,options} = await issueFixture(t);
  const {types} = await response<IssueOptions>(await request(admin,options),200);
  const parent = await response<Issue>(await request(admin,list,'POST',{title:'Списать ошибочную накладную'}),201);
  const child = await response<Issue>(await request(admin,list,'POST',{
    title:'Убрать копию для склада',typeId:types.find(type => type.subtask)!.id,parentId:parent.id,
  }),201);
  const creator = await db.pool.connect();
  try {
    await creator.query('BEGIN');
    await creator.query('SELECT last_number FROM issue_counters WHERE project_id=$1 FOR UPDATE',[main.id]);
    await response(await request(admin,'/issues/'+parent.key,'DELETE'),204);
    await rejected(await request(admin,'/issues/'+child.key),404,'NOT_FOUND');
  } finally {
    await creator.query('ROLLBACK');
    creator.release();
  }
});


test('a queued delete conceals a work item that was restricted before another transaction locked it',async t => {
  const {app,request,admin,member,db,main,list} = await issueFixture(t);
  const item = await response<Issue>(await request(admin,list,'POST',{title:'Сверить материалы внутреннего расследования'}),201);
  const {id:levelId} = await response<{id:string}>(await request(admin,'/projects/'+main.id+'/permission-levels','POST',{
    name:'Внутреннее расследование',principals:['role:admin'],
  }),201);
  await response(await request(admin,'/issues/'+item.key+'/security','PUT',{levelId}),204);
  const writer = await db.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[item.id]);
    await assert.rejects(app.get(Issues).remove(
      {id:member.id,sysadmin:false,sessionId:''},{id:item.id,projectId:main.id},{eventCaptured:true},
    ),(error:unknown) => error instanceof ApiError && error.getStatus() === 404);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});
