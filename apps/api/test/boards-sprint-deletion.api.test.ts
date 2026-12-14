import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Board, BoardIssue, BoardOverview, Issue, IssueHistory, Page, Sprint } from '@taskcup/shared';
import { SprintDeletionWorker } from '../src/modules/boards/sprint-deletion';
import { issueFixture, rejected, response } from './issues-fixture';

test('deleting a planned sprint survives a stopped worker and rejects a concurrent reassignment', async t => {
  const f = await issueFixture(t);
  await f.app.get(SprintDeletionWorker).onModuleDestroy();
  const {items: [board]} = await response<Page<Board>>(await f.request(f.member, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + board!.id;
  const sprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {
    name: 'Приёмка экспортных поставок со сбоями и сверка накладных',
  }), 201);
  const outside = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Новая партия маршрутизаторов'}), 201);
  const {rows: [seed]} = await f.db.pool.query<{count: number}>(
    `WITH imported AS (
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,board_sprint_id)
      SELECT i.project_id,1000+n,i.type_id,i.status_id,i.priority_id,
        'Повторно проверить комплектность контейнера № '||n,i.author_id,$2
      FROM issues i CROSS JOIN generate_series(1,1203) n WHERE i.id=$1 RETURNING id
    ) SELECT count(*)::int AS count FROM imported`, [outside.id,sprint.id],
  );
  const count = seed?.count;
  assert.equal(count, 1203);
  const sprintPath = path + '/sprints/' + sprint.id;
  await rejected(await f.request(f.viewer,sprintPath,'DELETE'),403,'FORBIDDEN');
  await rejected(await f.request(f.outsider,sprintPath,'DELETE'),404,'NOT_FOUND');
  const [assignment, deletion] = await Promise.all([
    f.request(f.member,path+'/move','POST',{version:1,issueIds:[outside.id],sprintId:sprint.id}),
    f.request(f.member,sprintPath,'DELETE'),
  ]);
  await response(deletion,204);
  assert.ok([200,404].includes(assignment.status), await assignment.text());

  const status = path + '/sprint-deletions/' + sprint.id;
  type DeletionStatus = {state: string; processed: number; errorCode: string | null};
  const progress = () => f.request(f.member,status).then(result => response<DeletionStatus>(result,200));
  assert.deepEqual(await progress(), {state:'queued',processed:0,errorCode:null});
  await rejected(await f.request(f.member,path+'/move','POST',{
    version:1,issueIds:[outside.id],sprintId:sprint.id,
  }),404,'NOT_FOUND');
  let finished = false;
  const restarted = new SprintDeletionWorker(f.db);
  restarted.onApplicationBootstrap();
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await progress();
      assert.notEqual(state.state,'failed',state.errorCode ?? '');
      if (state.state === 'completed') {
        assert.equal(state.processed,count + Number(assignment.status === 200));
        finished = true;
        break;
      }
      await delay(30);
    }
  } finally {
    await restarted.onModuleDestroy();
  }
  assert.equal(finished,true);
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE board_sprint_id=$1',[sprint.id])).rowCount,0);
  const event = await f.db.pool.query('SELECT 1 FROM outbox_events WHERE type=$1 AND payload->>\'sprintId\'=$2',
    ['sprint.deleted',sprint.id]);
  assert.equal(event.rowCount,1);
  const changes = await f.db.pool.query(
    `SELECT 1 FROM issue_history WHERE field='sprint' AND old_value=to_jsonb($1::uuid) AND new_value='null'`, [sprint.id],
  );
  assert.equal(changes.rowCount,count + Number(assignment.status === 200));
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer,'/issues/'+f.main.key+'-1001/history'),200);
  const change = history.items.find(({field})=>field==='sprint');
  assert.equal(change?.display?.beforeText,sprint.name);
  assert.equal(change?.display?.afterText,null);
  await rejected(await f.request(f.member,sprintPath,'DELETE'),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path+'/sprint-deletions/'+randomUUID()),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path+'/sprints?status=мусор'),400,'INVALID_INPUT');
  const search = await response<{values: string[]}>(await f.request(f.member,
    '/query/suggestions?field=sprint&prefix=' + encodeURIComponent('Приёмка экспортных')),200);
  assert.deepEqual(search.values,[]);
});

test('a shared sprint report only shows matching visible issues and lifecycle requires each member project', async t => {
  const f = await issueFixture(t);
  const another = await f.project('NORTH');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [another.id,f.member.id]);
  const filter = await response<{id: string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Контроль приёмки на двух складах', q:'project IN ("SHIP","NORTH") AND labels="приёмка"', share:{kind:'all'},
  }),201);
  const board = await response<Board>(await f.request(f.admin, '/projects/'+f.main.id+'/boards','POST',{
    name:'Приёмка оборудования',kind:'scrum',filterId:filter.id,
  }),201);
  const {items:[second]} = await response<Page<Board>>(await f.request(f.admin,'/projects/'+another.id+'/boards'),200);
  const path = '/boards/'+board.id;
  const alias = '/boards/'+second!.id;
  const sprint = await response<Sprint>(await f.request(f.admin,path+'/sprints','POST',{name:'Технический контроль первой смены'}),201);
  const url = path+'/sprints/'+sprint.id;
  await rejected(await f.request(f.member,url+'/start','POST'),403,'FORBIDDEN');
  const create = (projectId: string,title: string) => f.request(f.admin,'/projects/'+projectId+'/issues','POST',{
    title,labels:['приёмка'],
  }).then(result => response<Issue>(result,201));
  const local = await create(f.main.id,'Сверить документы по холодильному оборудованию');
  const remote = await create(another.id,'Проверить целостность датчиков на складе');
  await response(await f.request(f.admin,path+'/move','POST',{
    version:board.version,issueIds:[local.id,remote.id],sprintId:sprint.id,
  }),200);
  await rejected(await f.request(f.member,url+'/start','POST'),403,'FORBIDDEN');
  await f.db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [another.id,f.member.id]);
  await response(await f.request(f.member,url+'/start','POST'),200);
  const sorted = await response<Page<{id: string}>>(await f.request(f.member, '/query/search?' + new URLSearchParams({
    q: `project IN (SHIP, "${another.id}") AND sprint = "${sprint.id}" ORDER BY sprint ASC`,
  })), 200);
  assert.deepEqual(new Set(sorted.items.map(({id}) => id)), new Set([local.id, remote.id]));
  const report = await response<{incomplete: {id: string}[]}>(await f.request(f.member,
    alias+'/reports?kind=sprint&sprintId='+sprint.id),200);
  assert.deepEqual(report.incomplete.map(({id})=>id), [remote.id]);
  await rejected(await f.request(f.viewer,alias+'/reports?kind=sprint&sprintId='+sprint.id),404,'NOT_FOUND');
  const burndown = await response<{points: {remaining: number | null}[]}>(await f.request(f.member,
    alias+'/reports?kind=burndown&unit=issues&sprintId='+sprint.id),200);
  assert.equal(burndown.points.at(-1)?.remaining,1);
  await response(await f.request(f.admin,path,'DELETE'),204);
  const afterOrigin = await response<Page<Sprint>>(await f.request(f.member,alias+'/sprints?status=active'),200);
  assert.deepEqual(afterOrigin.items.map(({id})=>id),[sprint.id]);
  const next = await response<Sprint>(await f.request(f.member,alias+'/sprints','POST',{name:'Вторая смена распределительного склада'}),201);
  await response(await f.request(f.member,alias+'/sprints/'+sprint.id+'/complete','POST',{nextSprintId:next.id}),200);
  const localAfter = await response<Issue>(await f.request(f.member,'/issues/'+local.key),200);
  const remoteAfter = await response<Issue>(await f.request(f.member,'/issues/'+remote.key),200);
  assert.equal(localAfter.extensions?.sprint,next.id);
  assert.equal(remoteAfter.extensions?.sprint,next.id);
});

test('completion carries over an issue after it leaves the acting board filter', async t => {
  const f = await issueFixture(t);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Работа первой смены',q:'project = "SHIP"',share:{kind:'all'},
  }),201);
  const board = await response<Board>(await f.request(f.admin,'/projects/'+f.main.id+'/boards','POST',{
    name:'Часовая сверка накладных',kind:'scrum',filterId,
  }),201);
  const path = '/boards/'+board.id;
  const create = (name: string) => f.request(f.member,path+'/sprints','POST',{name}).then(result=>response<Sprint>(result,201));
  const first = await create('Первая смена');
  const next = await create('Вторая смена');
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Проверить комплект сопроводительных документов',
  }),201);
  await response(await f.request(f.member,path+'/move','POST',{
    version:board.version,issueIds:[issue.id],sprintId:first.id,
  }),200);
  await response(await f.request(f.admin,'/query/filters/'+filterId,'PATCH',{
    q:'project = "SHIP" AND labels = "опломбировано"',
  }),200);
  const sprint = path+'/sprints/'+first.id;
  await response(await f.request(f.member,sprint+'/start','POST'),200);
  await response(await f.request(f.member,sprint+'/complete','POST',{nextSprintId:next.id}),200);
  const carried = await response<Issue>(await f.request(f.member,'/issues/'+issue.key),200);
  assert.equal(carried.extensions?.sprint,next.id);
});

async function hiddenLevel(f: Awaited<ReturnType<typeof issueFixture>>) {
  const {rows: [level]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Только админы',ARRAY['role:admin']) RETURNING id", [f.main.id]);
  return level!.id;
}

for (const retry of [false, true]) test('sprint deletion requires access to every current issue' + (retry ? ' on retry' : ''), async t => {
  const f = await issueFixture(t);
  await f.app.get(SprintDeletionWorker).onModuleDestroy();
  const {items: [summary]} = await response<Page<Board>>(await f.request(f.admin, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + summary!.id;
  const board = await response<Board>(await f.request(f.admin, path), 200);
  const sprint = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Проверка отгрузочных документов'}), 201);
  const visible = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить накладные'}), 201);
  const restricted = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверить документы с ограниченным доступом'}), 201);
  await response(await f.request(f.admin, path + '/move', 'POST', {
    version: board.version, issueIds: [visible.id, restricted.id], sprintId: sprint.id,
  }), 200);
  const url = path + '/sprints/' + sprint.id;
  const jobs = () => f.db.pool.query<{state: string}>('SELECT state FROM board_sprint_deletions WHERE sprint_id=$1', [sprint.id]);
  if (retry) {
    await response(await f.request(f.admin, url, 'DELETE'), 204);
    await f.db.pool.query("UPDATE board_sprint_deletions SET state='failed' WHERE sprint_id=$1", [sprint.id]);
  }
  const level = await hiddenLevel(f);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [restricted.id, level]);
  await rejected(await f.request(f.member, '/issues/' + restricted.key), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, path + '/sprints/мусор', 'DELETE'), 400, 'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.member, url, 'DELETE'), 403), {
    error: {code: 'FORBIDDEN', message: 'Недостаточно прав.'},
  });
  assert.deepEqual((await jobs()).rows, retry ? [{state: 'failed'}] : []);
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE board_sprint_id=$1',[sprint.id])).rowCount, 2);
  await f.db.pool.query("UPDATE permission_levels SET principals=ARRAY['role:admin','role:member'] WHERE id=$1", [level]);
  await response(await f.request(f.member, '/issues/' + restricted.key), 200);
  await response(await f.request(f.member, url, 'DELETE'), 204);
  assert.deepEqual((await jobs()).rows, [{state: 'queued'}]);
});

test('sprint deletion checks reporter and assignee grants and refuses archived issues', async t => {
  const f = await issueFixture(t);
  const {items: [summary]} = await response<Page<Board>>(await f.request(f.admin, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + summary!.id;
  const board = await response<Board>(await f.request(f.admin, path), 200);
  const sprint = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Сверка груза и пломб'}), 201);
  const reported = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить маркировку'}), 201);
  const assigned = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверить пломбы', assigneeId: f.member.id}), 201);
  await response(await f.request(f.admin, path + '/move', 'POST', {
    version: board.version, issueIds: [reported.id, assigned.id], sprintId: sprint.id,
  }), 200);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin','author'] WHERE action='issue.edit'");
  const remove = () => f.request(f.member, path + '/sprints/' + sprint.id, 'DELETE');
  await response(await f.request(f.member, '/issues/' + assigned.key), 200);
  await rejected(await remove(), 403, 'FORBIDDEN');
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:admin','author','assignee'] WHERE action IN ('issue.view','issue.edit')",
  );
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE id=$1', [assigned.id]);
  await rejected(await remove(), 403, 'FORBIDDEN');
  await f.db.pool.query('UPDATE issues SET archived_at=NULL WHERE id=$1', [assigned.id]);
  await response(await remove(), 204);
});

for (const kind of ['filter', 'project'] as const) test('complete × hidden issue on ' + kind + ' board', async t => {
  const f = await issueFixture(t);
  const north = await f.project('NORTH');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [north.id, f.member.id]);
  const level = await hiddenLevel(f);
  let board: Board;
  if (kind === 'filter') {
    const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
      name: 'Склад', q: 'project = "SHIP"', share: {kind: 'all'}}), 201);
    board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
      name: 'Склад по фильтру', kind: 'scrum', filterId}), 201);
  } else {
    const first = (await response<Page<Board>>(await f.request(f.admin, '/projects/' + f.main.id + '/boards'), 200)).items[0]!;
    board = await response<Board>(await f.request(f.admin, '/boards/' + first.id), 200);
  }
  const path = '/boards/' + board.id;
  const s1 = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Первая'}), 201);
  const s2 = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Вторая'}), 201);
  const mk = (title: string) => f.request(f.admin, f.list, 'POST', {title}).then(r => response<Issue>(r, 201));
  const open = await mk('Видимая задача');
  const hidden = await mk('Скрытая задача');
  await response(await f.request(f.admin, path + '/move', 'POST', {version: board.version, issueIds: [open.id, hidden.id], sprintId: s1.id}), 200);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [hidden.id, level]);
  const remote = await response<Issue>(await f.request(f.admin, '/projects/' + north.id + '/issues', 'POST', {
    title: 'Сверить поставки на другом складе',
  }), 201);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1', [remote.id, s1.id]);
  await response(await f.request(f.admin, path + '/sprints/' + s1.id + '/start', 'POST'), 200);
  const ov = await response<BoardOverview>(await f.request(f.member, path + '/overview?sprintId=' + s1.id), 200);
  assert.equal(ov.columns.reduce((sum, column) => sum + column.count, 0), 1);
  const complete = path + '/sprints/' + s1.id + '/complete';
  await rejected(await f.request(f.viewer, complete, 'POST', {nextSprintId: s2.id}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, complete, 'POST', {nextSprintId: 'мусор'}), 400, 'INVALID_INPUT');
  const done = await response<Sprint>(await f.request(f.member, complete, 'POST', {nextSprintId: s2.id}), 200);
  assert.equal(done.status, 'completed');
  for (const secret of [hidden.id, hidden.key, hidden.title]) assert.ok(!JSON.stringify(done).includes(secret));
  const {rows} = await f.db.pool.query<{title: string; board_sprint_id: string | null}>(
    'SELECT title,board_sprint_id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY title', [[open.id, hidden.id, remote.id]]);
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.board_sprint_id, s2.id, row.title);
  const carried = await response<Page<BoardIssue>>(await f.request(f.member, path + '/cards?view=backlog&sprintId=' + s2.id), 200);
  assert.deepEqual(carried.items.map(({id}) => id), [open.id]);
});

for (const kind of ['filter', 'project']) test('backlog while sprint deletion is queued on ' + kind + ' board', async t => {
  const f = await issueFixture(t);
  await f.app.get(SprintDeletionWorker).onModuleDestroy();
  const directory = '/projects/' + f.main.id + '/boards';
  let board: Board;
  if (kind === 'filter') {
    const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
      name: 'Контроль отгрузок', q: 'project = SHIP', share: {kind: 'all'},
    }), 201);
    board = await response<Board>(await f.request(f.admin, directory, 'POST', {
      name: 'Отгрузки по фильтру', filterId, kind: 'scrum',
    }), 201);
  } else {
    const {items: [projectBoard]} = await response<Page<Board>>(await f.request(f.member, directory), 200);
    board = await response<Board>(await f.request(f.member, '/boards/' + projectBoard!.id), 200);
  }
  const path = '/boards/' + board.id;
  const sprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {name: 'Удаляемый'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Задача в удаляемом спринте'}), 201);
  await response(await f.request(f.member, path + '/move', 'POST', {version: board.version, issueIds: [issue.id], sprintId: sprint.id}), 200);
  await response(await f.request(f.member, path + '/sprints/' + sprint.id, 'DELETE'), 204);
  await response(await f.request(f.member, f.list, 'POST', {title: 'Новая задача в бэклоге'}), 201);
  await response(await f.request(f.member, f.list, 'POST', {title: 'Следующая задача в бэклоге'}), 201);
  const cards = await response<Page<BoardIssue>>(await f.request(f.member, path + '/cards?view=backlog&limit=1'), 200);
  const ov = await response<BoardOverview>(await f.request(f.member, path + '/overview'), 200);
  const card = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(card.extensions?.sprint, undefined);
  const queued = cards.items.find(({id}) => id === issue.id);
  assert.equal(queued?.sprintId, null);
  assert.ok(cards.nextCursor);
  assert.equal(ov.backlog.find(b => b.sprintId === null)?.count, 3);
  await rejected(await f.request(f.member, path + '/cards?view=backlog&sprintId=' + sprint.id), 404, 'NOT_FOUND');
  const q = await response<Page<{id: string}>>(await f.request(f.member, '/query/search?' + new URLSearchParams({q: 'project = SHIP AND sprint IS EMPTY', limit: '50'})), 200);
  assert.ok(q.items.some(({id}) => id === issue.id));
});

test('failed sprint deletion retry after losing rights in member project', async t => {
  const f = await issueFixture(t);
  await f.app.get(SprintDeletionWorker).onModuleDestroy();
  const north = await f.project('NORTH');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [north.id, f.member.id]);
  const {items: [board]} = await response<Page<Board>>(await f.request(f.member, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + board!.id;
  const sprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {name: 'Общий'}), 201);
  const remote = await response<Issue>(await f.request(f.admin, '/projects/' + north.id + '/issues', 'POST', {title: 'Задача NORTH'}), 201);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1', [remote.id, sprint.id]);
  await response(await f.request(f.member, path + '/sprints/' + sprint.id, 'DELETE'), 204);
  // Simulate a committed batch followed by a worker failure. The processed
  // project's grant still belongs to the sprint deletion's scope.
  await f.db.pool.query('UPDATE issues SET board_sprint_id=NULL WHERE id=$1', [remote.id]);
  await f.db.pool.query("UPDATE board_sprint_deletions SET state='failed',processed=1 WHERE sprint_id=$1", [sprint.id]);
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [north.id, f.member.id]);
  await rejected(await f.request(f.member, path + '/sprints/' + sprint.id, 'DELETE'), 403, 'FORBIDDEN');
  const {rows: [job]} = await f.db.pool.query('SELECT state FROM board_sprint_deletions WHERE sprint_id=$1', [sprint.id]);
  assert.equal(job.state, 'failed');
});

test('another sprint manager resumes a failed deletion after the initiator is deactivated', async t => {
  const f = await issueFixture(t);
  await f.app.get(SprintDeletionWorker).onModuleDestroy();
  const {items: [first]} = await response<Page<Board>>(await f.request(f.member, '/projects/' + f.main.id + '/boards'), 200);
  const board = await response<Board>(await f.request(f.member, '/boards/' + first!.id), 200);
  const path = '/boards/' + board.id;
  const sprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {name: 'Сбойный'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Застрявшая задача'}), 201);
  await response(await f.request(f.member, path + '/move', 'POST', {version: board.version, issueIds: [issue.id], sprintId: sprint.id}), 200);
  await response(await f.request(f.member, path + '/sprints/' + sprint.id, 'DELETE'), 204);
  await f.db.pool.query("UPDATE board_sprint_deletions SET state='failed',error_code='SPRINT_DELETION_BATCH_FAILED' WHERE sprint_id=$1", [sprint.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  await rejected(await f.request(f.outsider, path + '/sprints/' + sprint.id, 'DELETE'), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, path + '/sprints/' + sprint.id, 'DELETE'), 204);
  const status = await response<{state: string; errorCode: string | null}>(
    await f.request(f.admin, path + '/sprint-deletions/' + sprint.id), 200);
  const cards = await response<Page<BoardIssue>>(await f.request(f.admin, path + '/cards?view=backlog&limit=50'), 200);
  assert.equal(status.state, 'queued');
  assert.equal(status.errorCode, null);
  assert.ok(cards.items.some(({id}) => id === issue.id));

  const restarted = new SprintDeletionWorker(f.db);
  t.after(() => restarted.onModuleDestroy());
  restarted.onApplicationBootstrap();
  let completed = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    const progress = await response<{state: string}>(await f.request(f.admin, path + '/sprint-deletions/' + sprint.id), 200);
    if (progress.state === 'completed') {
      completed = true;
      break;
    }
    await delay(30);
  }
  assert.ok(completed);
  const {rows} = await f.db.pool.query(
    "SELECT payload->>'actorId' AS actor FROM outbox_events WHERE type='sprint.deleted' AND payload->>'sprintId'=$1",
    [sprint.id],
  );
  assert.deepEqual(rows, [{actor: f.admin.id}]);
});
