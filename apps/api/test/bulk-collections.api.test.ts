import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {BulkTask, Issue, IssueHistory, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const create = (fields: Record<string,unknown>) => f.request(f.member,f.list,'POST',fields)
    .then(res => response<Issue>(res,201));
  async function enqueue(issue: Issue, operation: Record<string,unknown>, actor = f.admin) {
    return response<BulkTask>(await f.request(actor,'/bulk/tasks','POST',{
      selection:{issues:[issue.id]},operation:{kind:'edit',...operation},
    }),202);
  }
  async function finish(id: string, actor = f.admin) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const task = await response<BulkTask>(await f.request(actor,'/bulk/tasks/' + id),200);
      if (task.state !== 'queued' && task.state !== 'running') return task;
      await delay(50);
    }
    assert.fail('Bulk edit did not complete');
  }
  const issue = (item: Issue) => f.request(f.admin,'/issues/' + item.key).then(res => response<Issue>(res,200));
  const edit = async (item: Issue, operation: Record<string,unknown>, actor = f.admin) =>
    finish((await enqueue(item,operation,actor)).id,actor);
  return {...f,create,edit,enqueue,finish,issue};
}

test('bulk collection edits share component/version rules and retain ordinary field history', async t => {
  const f = await fixture(t);
  const {id:projectId} = f.main;
  const createOption = (route: string, name: string) => f.request(f.admin,'/projects/'+projectId+'/'+route,'POST',{name})
    .then(res => response<{id:string}>(res,201)).then(row => row.id);
  const previousComponent = await createOption('components','Импорт накладных');
  const addedComponent = await createOption('components','Расчёт маршрутов');
  const previousVersion = await createOption('versions','Склад 2027.04');
  const addedVersion = await createOption('versions','Склад 2027.12');
  const item = await f.create({
    title:'Отследить поставку по номеру партии',
    extensions:{components:[previousComponent],fixVersions:[previousVersion],affectedVersions:[previousVersion]},
  });
  for (const [mode,componentIds,versionIds,expectedComponents,expectedVersions] of [
    ['add',[addedComponent],[addedVersion],[previousComponent,addedComponent],[previousVersion,addedVersion]],
    ['remove',[previousComponent],[previousVersion],[addedComponent],[addedVersion]],
    ['replace',[previousComponent],[previousVersion],[previousComponent],[previousVersion]],
    ['clear',undefined,undefined,[],[]],
  ] as const) {
    const done = await f.edit(item,{collections:{
      components:{mode,values:componentIds},
      fixVersions:{mode,values:versionIds},
      affectedVersions:{mode,values:versionIds},
    }});
    assert.equal(done.succeeded,1,JSON.stringify(done.results));
    const extensions = (await f.issue(item)).extensions ?? {};
    const components = extensions.components as {id:string}[] | undefined;
    assert.deepEqual(new Set(components?.map(row => row.id)),new Set(expectedComponents));
    for (const field of ['fixVersions','affectedVersions'])
      assert.deepEqual(new Set(extensions[field] as string[] | undefined),new Set(expectedVersions));
  }
  const {rows} = await f.db.pool.query<{field:string;n:number}>(
    'SELECT field,count(*)::int AS n FROM issue_history WHERE issue_id=$1 GROUP BY field ORDER BY field',[item.id],
  );
  assert.deepEqual(rows,[
    {field:'affectedVersions',n:4},{field:'components',n:4},{field:'fixVersions',n:4},
  ]);
  await rejected(await f.request(f.admin,'/bulk/tasks','POST',{
    selection:{issues:[item.id]},operation:{kind:'edit',collections:{components:{mode:'add',values:['не-id']}}},
  }),400,'INVALID_INPUT');
});

test('bulk managed watcher edits validate recipients atomically and require watcher management', async t => {
  const f = await fixture(t);
  const item = await f.create({title:'Проверить очередь отгрузки'});
  const path = '/issues/' + item.key;
  const watcherIds = async () => new Set((await response<Page<{id:string}>>(
    await f.request(f.admin,path+'/watchers/members'),200,
  )).items.map(row => row.id));
  const addViewer = {collections:{watchers:{mode:'add',values:[f.viewer.id]}}};
  assert.equal((await f.edit(item,addViewer,f.member)).results[0]?.errorCode,'FORBIDDEN');
  assert.deepEqual(await watcherIds(),new Set([f.member.id]));
  const hidden = await f.edit(item,{fields:{labels:['изменение должно откатиться']},collections:{
    watchers:{mode:'add',values:[f.viewer.id,f.outsider.id]},
  }});
  assert.deepEqual(hidden.results.map(row => row.errorCode),['NOT_FOUND']);
  assert.deepEqual((await f.issue(item)).labels,[]);
  assert.deepEqual(await watcherIds(),new Set([f.member.id]));
  for (const [mode,values,expected] of [
    ['add',[f.viewer.id],[f.member.id,f.viewer.id]],
    ['remove',[f.member.id],[f.viewer.id]],
    ['replace',[f.admin.id],[f.admin.id]],
    ['clear',undefined,[]],
  ] as const) {
    const result = await f.edit(item,{collections:{watchers:{mode,values}}});
    assert.equal(result.succeeded,1,JSON.stringify(result.results));
    assert.deepEqual(await watcherIds(),new Set(expected));
  }
  const {rows} = await f.db.pool.query<{new_value:number}>(`
    SELECT new_value FROM issue_history WHERE issue_id=$1 AND field='watchers' ORDER BY created_at,id`,[item.id]);
  assert.deepEqual(rows.map(row => row.new_value),[2,1,1,0]);
  const history = async () => (await response<Page<IssueHistory>>(
    await f.request(f.viewer,path+'/history'),200,
  )).items.filter(item => item.field === 'watchers');
  assert.equal((await history()).length,4);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='issue-extras.watchers.view'",
  );
  assert.deepEqual(await history(),[]);
});

test('bulk collection add preserves the manual edit committed during a retry', async t => {
  const f = await fixture(t);
  const item = await f.create({title:'Согласовать окно доставки',labels:['запланировано']});
  const lock = await f.db.pool.connect();
  let id: string;
  try {
    await lock.query('BEGIN');
    await lock.query('UPDATE issues SET labels=$2 WHERE id=$1',[item.id,['запланировано','подтверждено складом']]);
    ({id} = await f.enqueue(item,{collections:{labels:{mode:'add',values:['проверено диспетчером']}}}));
    let retry = 0;
    for (let attempt = 0; attempt < 100 && retry === 0; attempt++) {
      const {rows:[task]} = await f.db.pool.query<{attempts:number}>(
        'SELECT attempts FROM bulk_tasks WHERE id=$1',[id],
      );
      retry = task?.attempts ?? 0;
      if (retry === 0) await delay(25);
    }
    assert.ok(retry > 0,'Bulk edit should wait for a retry while the manual edit holds the issue lock');
    await lock.query('COMMIT');
  } catch (error) {
    await lock.query('ROLLBACK');
    throw error;
  } finally {
    lock.release();
  }
  assert.equal((await f.finish(id)).succeeded,1);
  assert.deepEqual((await f.issue(item)).labels,['запланировано','подтверждено складом','проверено диспетчером']);
});
