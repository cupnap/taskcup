import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { Board, Issue, ScopeReport } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM boards WHERE project_id=$1', [f.main.id],
  );
  const {rows: statuses} = await f.db.pool.query<{id: string; category: string}>(
    'SELECT id,category FROM issue_statuses WHERE project_id=$1', [f.main.id],
  );
  const status = new Map(statuses.map(row => [row.category, row.id]));
  const {rows: [epic]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND epic', [f.main.id],
  );
  const epicType = epic!.id;
  const at = (day: number) => new Date(Date.now() + day * 86_400_000).toISOString().slice(0, 10) + 'T12:00:00.000Z';
  const issue = async (title: string, options: {points?: number; typeId?: string; parentId?: string; done?: boolean; secure?: boolean} = {}) => {
    const item = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
      title, typeId: options.typeId, parentId: options.parentId,
    }), 201);
    await f.db.pool.query(
      'UPDATE issues SET created_at=$2,story_points=$3,status_id=$4,resolved_at=$5 WHERE id=$1',
      [item.id, at(-14), options.points ?? null, status.get(options.done ? 'done' : 'todo'), options.done ? at(-6) : null],
    );
    if (options.secure) {
      await f.db.pool.query(
        `WITH restricted AS (
          INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,$3,ARRAY['role:admin']) RETURNING id
        ) UPDATE issues SET security_level_id=restricted.id FROM restricted WHERE issues.id=$2`,
        [f.main.id, item.id, 'Закрытые договоры · '+item.key],
      );
    }
    return item;
  };
  const history = async (item: Issue, field: string, before: unknown, after: unknown, day: number) => {
    await f.db.pool.query(
      'INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [item.id, f.admin.id, field, JSON.stringify(before), JSON.stringify(after), at(day)],
    );
  };
  const sprint = async (name: string, start: number, stop: number) => {
    const {rows: [result]} = await f.db.pool.query<{id: string}>(
      `INSERT INTO board_sprints(board_id,project_id,name,status,created_at,started_at,completed_at,start_date,end_date)
       VALUES ($1,$2,$3,'completed',$4,$5,$6,($5::timestamptz AT TIME ZONE 'UTC')::date,($6::timestamptz AT TIME ZONE 'UTC')::date) RETURNING id`,
      [board!.id, f.main.id, name, at(-16), at(start), at(stop)],
    );
    return result!.id;
  };
  const url = '/boards/' + board!.id + '/reports';
  return {...f, url, issue, status, epicType, history, sprint, at};
}

test('epic progress includes visible issue details and remaining epic work uses sprint boundaries and reopen history', async t => {
  const f = await fixture(t);
  const epic = await f.issue('Перенос оплаты на новый шлюз', {typeId: f.epicType});
  const approved = await f.issue('Проверить возврат предоплаты', {parentId: epic.id, points: 5, done: true});
  const reopened = await f.issue('Сверить ведомость по возвратам', {parentId: epic.id, points: 3});
  const hidden = await f.issue('Проверить закрытый договор', {parentId: epic.id, points: 13, secure: true});
  await f.issue('Согласовать изменения без оценки', {parentId: epic.id});
  await f.history(approved, 'statusId', f.status.get('todo'), f.status.get('done'), -6);
  await f.history(reopened, 'statusId', f.status.get('todo'), f.status.get('done'), -11);
  await f.history(reopened, 'statusId', f.status.get('done'), f.status.get('todo'), -5);
  const requirements = await f.sprint('Приёмка требований', -13, -9);
  const delivery = await f.sprint('Пробный запуск', -8, -4);

  const params = '&epicId=' + epic.id;
  const view = await response<ScopeReport>(await f.request(f.viewer, f.url + '?kind=epicReport' + params), 200);
  assert.equal(view.id, epic.id);
  assert.equal(view.name, epic.title);
  assert.deepEqual(view.totals, {scope: 3, completed: 1, remaining: 2, unestimated: 1});
  assert.equal(view.issues.find(row => row.id === approved.id)?.completed, true);
  assert.equal(view.issues.some(row => row.id === hidden.id), false);
  const burndown = await response<ScopeReport>(await f.request(f.viewer, f.url + '?kind=epicBurndown' + params), 200);
  assert.deepEqual(burndown.totals, {scope: 8, completed: 5, remaining: 3, unestimated: 1});
  assert.equal(burndown.points.find(row => row.sprintId === requirements)?.completed, 0);
  assert.equal(burndown.points.find(row => row.sprintId === requirements)?.remaining, 8);
  assert.equal(burndown.points.find(row => row.sprintId === delivery)?.completed, 5);
  assert.equal(burndown.points.find(row => row.sprintId === delivery)?.remaining, 3);
  assert.ok(burndown.forecast.sprints && burndown.forecast.sprints > 0);
  const admin = await response<ScopeReport>(await f.request(f.admin, f.url + '?kind=epicBurndown' + params), 200);
  assert.equal(admin.totals.scope, 21);

  const privateEpic = await f.issue('Стратегия по закрытым договорам', {typeId: f.epicType, secure: true});
  for (const kind of ['epicReport','epicBurndown']) {
    const path = f.url + '?kind=' + kind + '&epicId=';
    const nonexistent = await response(await f.request(f.viewer, path + randomUUID()), 404);
    assert.deepEqual(await response(await f.request(f.viewer, path + privateEpic.id), 404), nonexistent);
    await rejected(await f.request(f.viewer, path + approved.id), 404, 'NOT_FOUND');
    await rejected(await f.request(f.viewer, path + 'мусор'), 400, 'INVALID_INPUT');
    await rejected(await f.request(f.outsider, path + epic.id), 404, 'NOT_FOUND');
  }
});

test('the release forecast projects completion dates and remaining release work tracks fix-version changes', async t => {
  const f = await fixture(t);
  const {rows: [version]} = await f.db.pool.query<{id: string; name: string}>(
    `INSERT INTO release_versions(project_id,name,position,start_date,release_date)
     VALUES ($1,'Сентябрьские обновления',1,$2::date,$3::date) RETURNING id,name`,
    [f.main.id, f.at(-13).slice(0, 10), f.at(20).slice(0, 10)],
  );
  const done = await f.issue('Обновить правила региональной доставки', {points: 8, done: true});
  const added = await f.issue('Подготовить памятку диспетчера', {points: 5});
  const removed = await f.issue('Снять из выпуска устаревшие формы', {points: 3});
  const hidden = await f.issue('Проверить планы закрытого заказчика', {points: 21, secure: true});
  const jsonVersion = JSON.stringify([version]);
  await f.db.pool.query(
    `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
     SELECT $1,id,'fixVersions',$3 FROM unnest($2::uuid[]) id`, [f.main.id, [done.id,added.id,hidden.id], version!.id],
  );
  await f.history(done,'statusId',f.status.get('todo'),f.status.get('done'),-6);
  await f.history(added,'fixVersions','[]',jsonVersion,-7);
  await f.history(removed,'fixVersions',jsonVersion,'[]',-5);
  await f.history(removed,'statusId',f.status.get('todo'),f.status.get('in_progress'),-12);
  const first = await f.sprint('Формирование плана выпуска',-13,-9);
  const second = await f.sprint('Подготовка к распространению',-8,-4);
  const params = '&versionId=' + version!.id;
  const report = await response<ScopeReport>(await f.request(f.viewer, f.url + '?kind=versionReport' + params), 200);
  assert.deepEqual(report.totals, {scope:13, completed:8, remaining:5, unestimated:0});
  assert.ok(report.forecast.date);
  assert.ok(report.forecast.optimisticDate && report.forecast.optimisticDate < report.forecast.date);
  assert.ok(report.forecast.pessimisticDate && report.forecast.pessimisticDate > report.forecast.date);
  assert.equal(report.plannedStart, f.at(-13).slice(0, 10));
  assert.equal(report.plannedEnd, f.at(20).slice(0, 10));
  assert.ok(report.points.some(point => point.scope === 16));
  assert.equal(report.points.at(-1)?.scope, 13);
  assert.deepEqual(report.issues.map(item => item.id).sort(), [done.id, added.id].sort());

  const burn = await response<ScopeReport>(await f.request(f.viewer, f.url + '?kind=releaseBurndown' + params), 200);
  assert.deepEqual(burn.points.filter(point => point.sprintId).map(point => [point.sprintId,point.scope,point.completed,point.added]),
    [[first,11,0,0], [second,13,8,2]]);
  assert.equal(burn.forecast.sprints, 2);
  for (const kind of ['versionReport','releaseBurndown']) {
    const path = f.url + '?kind=' + kind;
    await rejected(await f.request(f.outsider, path + params),404,'NOT_FOUND');
    await rejected(await f.request(f.viewer, path + '&versionId=' + randomUUID()),404,'NOT_FOUND');
    await rejected(await f.request(f.viewer, path + '&versionId=мусор'),400,'INVALID_INPUT');
    await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='report.view'");
    await rejected(await f.request(f.viewer, path + params),403,'FORBIDDEN');
    await response(await f.request(f.member, path + params),200);
    await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='report.view'");
  }
});


test('epic scope follows cross-project children on a composed board after report access changes', async t => {
  const f = await fixture(t);
  const second = await f.project('DOCK');
  const epic = await f.issue('Переоборудование зоны выдачи', {typeId:f.epicType});
  const local = await f.issue('Подготовить ведомость приёмки', {parentId:epic.id});
  const remote = await response<Issue>(await f.request(f.admin,'/projects/' + second.id + '/issues','POST',{
    title:'Установить оборудование для выдачи',parentId:epic.id,
  }),201);
  const {id:filterId} = await response<{id: string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Две площадки выдачи',q:'project IN (SHIP, DOCK)',share:{kind:'all'},
  }),201);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Переоборудование двух площадок',kind:'scrum',filterId,
  }),201);
  const url = '/boards/' + board.id + '/reports?kind=epicReport&epicId=' + epic.id;
  const allowed = async () => (await response<ScopeReport>(await f.request(f.viewer,url),200)).issues.map(issue => issue.key).sort();
  assert.deepEqual(await allowed(),[local.key]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[second.id,f.viewer.id]);
  assert.deepEqual(await allowed(),[local.key,remote.key].sort());
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[second.id,f.viewer.id]);
  assert.deepEqual(await allowed(),[local.key]);
});
