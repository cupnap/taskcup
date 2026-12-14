import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { DashboardWidgetData, Issue } from '@taskcup/shared';
import { issueFixture, response, type IssueTestUser } from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=ANY($1::uuid[])", [[f.admin.id, f.viewer.id]]);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const {rows: [clock]} = await f.db.pool.query<{today: string; release: string; forecast: string}>(
    `SELECT ((now() AT TIME ZONE 'Europe/Athens')::date)::text AS today,
      ((now() AT TIME ZONE 'Europe/Athens')::date+3)::text AS release,
      ((now() AT TIME ZONE 'Europe/Athens')::date+2)::text AS forecast`,
  );
  async function issue(title: string, category: string, points: number, hide = false) {
    const item = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201);
    await f.db.pool.query(
      `UPDATE issues SET status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND category=$3 ORDER BY position,id LIMIT 1),
        story_points=$4,due_date=$5,created_at=transaction_timestamp()-interval '3 days',
        resolved_at=CASE WHEN $3='done' THEN transaction_timestamp()-interval '1 day' END
        WHERE id=$1`, [item.id, f.main.id, category, points, clock!.today],
    );
    if (hide) await f.db.pool.query(
      `WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
        VALUES ($1,'Только отдел сертификации',ARRAY['role:admin']) RETURNING id)
        UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, item.id],
    );
    return item;
  }
  function widget(kind: string, settings: object = {}) {
    return {id: randomUUID(), column: 0, kind, ...settings};
  }
  async function dashboard(widgets: {id: string}[]) {
    const {id} = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
      name: 'Планирование выдачи зимних заказов', widgets, share: {kind: 'all'},
    }), 201);
    return (widgetId: string, user: IssueTestUser = f.viewer, search = '') =>
      f.request(user, '/dashboards/' + id + '/widgets/' + widgetId + search);
  }
  async function sprint(name: string, state: 'active' | 'planned' = 'active') {
    const {rows: [row]} = await f.db.pool.query<{id: string}>(
      `INSERT INTO board_sprints(board_id,project_id,name,status,started_at,start_date,end_date)
        VALUES ($1,$2,$3,$4,CASE WHEN $4='active' THEN now()-interval '2 days' END,$5::date-2,$5) RETURNING id`,
      [board!.id, f.main.id, name, state, clock!.release],
    );
    return row!.id;
  }
  async function version(name: string, position: number, released = false, archived = false) {
    const {rows: [row]} = await f.db.pool.query<{id: string}>(
      `INSERT INTO release_versions(project_id,name,start_date,release_date,position,released,archived)
        VALUES ($1,$2,$3::date-1,$4,$5,$6,$7) RETURNING id`,
      [f.main.id, name, clock!.today, clock!.release, position, released, archived],
    );
    return row!.id;
  }
  return {...f, boardId: board!.id, clock: clock!, widget, dashboard, issue, sprint, version};
}

test('Days Remaining follows the current active sprint and never exposes a hidden board', async t => {
  const f = await fixture(t);
  const focus = f.widget('daysRemaining', {boardId: f.boardId});
  const get = await f.dashboard([focus]);
  assert.deepEqual((await response<DashboardWidgetData>(await get(focus.id), 200)).rows, []);
  const name = 'Доставка по зимним маршрутам';
  const sprintId = await f.sprint(name);
  const active = await response<DashboardWidgetData>(await get(focus.id), 200);
  const day = Date.parse(f.clock.today);
  const workdays = [1, 2, 3].filter(offset => {
    const weekday = new Date(day + offset * 86_400_000).getUTCDay();
    return weekday >= 1 && weekday <= 5;
  }).length;
  assert.deepEqual(active.rows, [{sprintId, name, status: 'active', endDate: f.clock.release, daysRemaining: workdays}]);
  await response(await get(focus.id, f.outsider), 404);
  await f.db.pool.query("UPDATE board_sprints SET status='completed',completed_at=now() WHERE id=$1", [sprintId]);
  assert.deepEqual((await response<DashboardWidgetData>(await get(focus.id), 200)).rows, []);
  await response(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Некорректный источник', widgets: [{...focus, boardId: 'мусор'}],
  }), 400);
  await response(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Несуществующий спринт', widgets: [{...focus, sprintId: randomUUID()}],
  }), 404);
});

test('Sprint progress and remaining work use the history of visible committed, added and reopened issues', async t => {
  const f = await fixture(t);
  const sprintId = await f.sprint('Ночные рейсы по области');
  const settings = {boardId: f.boardId, sprintId};
  const health = f.widget('sprintHealth', settings);
  const burndown = f.widget('sprintBurndown', settings);
  const points = f.widget('sprintBurndown', {...settings, unit: 'points'});
  const get = await f.dashboard([health, burndown, points]);
  const open = await f.issue('Закрепить аварийный комплект на борту', 'in_progress', 5);
  const done = await f.issue('Получить допуск на перевозку', 'done', 5);
  const hidden = await f.issue('Согласовать частную заявку', 'todo', 13, true);
  await f.db.pool.query('UPDATE issues SET flagged=true WHERE id=$1', [open.id]);
  await f.db.pool.query(
    `INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points)
      VALUES ($1,$2,now()-interval '3 days',5),($1,$3,now()-interval '36 hours',5),($1,$4,now()-interval '3 days',13)`,
    [sprintId, open.id, done.id, hidden.id],
  );
  await f.db.pool.query(
    `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT $1,$2,'resolvedAt','null'::jsonb,to_jsonb(resolved_at),resolved_at FROM issues WHERE id=$1`, [done.id, f.admin.id],
  );
  const readActual = async () => (await response<DashboardWidgetData>(await get(burndown.id), 200))
    .rows.filter(row => row.remaining !== null).map(row => row.remaining);
  await t.test('remaining sprint work tracks scope additions and completion by issue count or points', async () => {
    assert.deepEqual(await readActual(), [1, 2, 1, 1]);
    const pointsData = await response<DashboardWidgetData>(await get(points.id), 200);
    assert.deepEqual(pointsData.rows.filter(row => row.remaining !== null).map(row => [row.unit, row.remaining]),
      [['points', 5], ['points', 10], ['points', 5], ['points', 5]]);
  });
  await t.test('the sprint summary distinguishes scope changes from re-estimates and counts only visible blockers', async () => {
    const visibleHealth = await response<DashboardWidgetData>(await get(health.id), 200);
    const allHealth = await response<DashboardWidgetData>(await get(health.id, f.admin), 200);
    assert.deepEqual([visibleHealth.rows[0]?.todo, visibleHealth.rows[0]?.inProgress, visibleHealth.rows[0]?.done,
      visibleHealth.rows[0]?.blocked, visibleHealth.rows[0]?.committed, visibleHealth.rows[0]?.scopeChange], [0, 1, 1, 1, 5, 100]);
    assert.equal(allHealth.rows[0]?.todo, 1);
    await f.db.pool.query('UPDATE issues SET story_points=8 WHERE id=$1', [open.id]);
    const reestimated = await response<DashboardWidgetData>(await get(health.id), 200);
    assert.equal(reestimated.rows[0]?.total, 13);
    assert.equal(reestimated.rows[0]?.scopeChange, 100);
  });
  await f.db.pool.query(
    `WITH reopened AS (UPDATE issues SET resolved_at=NULL,
      status_id=(SELECT id FROM issue_statuses WHERE project_id=$3 AND category='todo' ORDER BY position,id LIMIT 1)
      WHERE id=$1 RETURNING id)
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT id,$2,'resolvedAt',to_jsonb(now()-interval '1 day'),'null'::jsonb,now()-interval '6 hours' FROM reopened`,
    [done.id, f.admin.id, f.main.id],
  );
  await t.test('remaining sprint work includes issues reopened after completion', async () => {
    assert.deepEqual(await readActual(), [1, 2, 1, 2, 2]);
  });
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='report.view'",
  );
  await t.test('Sprint gadget reads obey report access changes', async () => {
    const missing = await response(await get(randomUUID()), 404);
    assert.deepEqual(await response(await get(health.id), 404), missing);
    assert.deepEqual(await response(await get(burndown.id), 404), missing);
    await response(await get(burndown.id, f.member), 200);
  });
});

test('the board preview uses its column layout and only shows visible issues in the selected sprint', async t => {
  const f = await fixture(t);
  const sprintId = await f.sprint('Рейсы через распределительный центр');
  const wallboard = f.widget('agileWallboard', {boardId: f.boardId, sprintId});
  const get = await f.dashboard([wallboard]);
  const visible = await f.issue('Принять возвратные ящики', 'in_progress', 1);
  const hidden = await f.issue('Передать контракт в защищённый архив', 'in_progress', 1, true);
  await f.issue('Перевести архив на другой склад в следующем спринте', 'in_progress', 1);
  await f.db.pool.query(
    'UPDATE issues SET board_sprint_id=$1 WHERE id=ANY($2::uuid[])', [sprintId, [visible.id, hidden.id]],
  );
  const shown = await response<DashboardWidgetData>(await get(wallboard.id), 200);
  assert.deepEqual(shown.rows.filter(row => row.key).map(({key, title, count}) => [key, title, count]),
    [[visible.key, visible.title, 1]]);
  assert.equal(shown.rows.filter(row => !row.key && row.count === 0).length, 2);
  const all = await response<DashboardWidgetData>(await get(wallboard.id, f.admin), 200);
  assert.deepEqual(all.rows.filter(row => row.key).map(row => row.key).sort(), [visible.key, hidden.key].sort());
  await response(await get(wallboard.id, f.outsider), 404);
});

test('the calendar, release schedule and release forecast use release dates, visible progress and estimate velocity', async t => {
  const f = await fixture(t);
  const versionId = await f.version('Зимний цикл выдачи', 1);
  await f.version('Ранее опубликованный выпуск', 2, true);
  await f.version('Архивный выпуск', 3, false, true);
  const visible = await f.issue('Доставить комплект зимних шин', 'todo', 6);
  const done = await f.issue('Принять складские стеллажи', 'done', 3);
  const hidden = await f.issue('Пересчитать стеллажи секретного склада', 'done', 90, true);
  await f.db.pool.query(
    `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT $1,id,'fixVersions',$2 FROM unnest($3::uuid[]) id`, [f.main.id, versionId, [visible.id, done.id, hidden.id]],
  );
  const calendar = f.widget('calendar', {source: {kind: 'tql', q: 'project = SHIP'}});
  const roadmap = f.widget('roadMap', {projectId: f.main.id, days: 30});
  const forecast = f.widget('versionReport', {projectId: f.main.id, versionId});
  const get = await f.dashboard([calendar, roadmap, forecast]);
  await t.test('Calendar shows due and release dates and can load a distant month', async () => {
    const scheduled = await response<DashboardWidgetData>(await get(calendar.id), 200);
    assert.deepEqual(scheduled.rows.filter(row => row.kind === 'issue').map(({key, day}) => [key, day]),
      [[visible.key, f.clock.today], [done.key, f.clock.today]]);
    assert.ok(scheduled.rows.some(row => row.kind === 'version' && row.id === versionId && row.day === f.clock.release));
    const future = await f.issue('Перенести сезонное обновление', 'todo', 3);
    const {rows: [futureDate]} = await f.db.pool.query<{day: string; month: string}>(
      `UPDATE issues SET due_date=(current_date+interval '6 months')::date WHERE id=$1
        RETURNING due_date::text AS day,to_char(due_date,'YYYY-MM') AS month`, [future.id],
    );
    const selectedMonth = await response<DashboardWidgetData>(await get(calendar.id, f.viewer, '?month=' + futureDate!.month), 200);
    assert.deepEqual(selectedMonth.rows.map(({key, day}) => [key, day]), [[future.key, futureDate!.day]]);
    for (const invalid of ['2026-13', '0000-01', 'мусор'])
      await response(await get(calendar.id, f.viewer, '?month=' + encodeURIComponent(invalid)), 400);
    await response(await get(roadmap.id, f.viewer, '?month=' + futureDate!.month), 400);
  });
  await t.test('Road Map lists only upcoming unreleased versions with visible progress', async () => {
    const releases = await response<DashboardWidgetData>(await get(roadmap.id), 200);
    assert.deepEqual(releases.rows.map(({id, todo, done}) => [id, todo, done]), [[versionId, 1, 1]]);
  });
  await t.test('the release forecast estimates three dates using current issue access', async () => {
    const report = await response<DashboardWidgetData>(await get(forecast.id), 200);
    assert.deepEqual(report.rows.map(({id, totalEstimate, completedEstimate, projectedDate, optimisticDate, pessimisticDate}) =>
      [id, totalEstimate, completedEstimate, projectedDate, optimisticDate, pessimisticDate]),
    [[versionId, 9, 3, f.clock.forecast, f.clock.forecast, f.clock.release]]);
    const admin = await response<DashboardWidgetData>(await get(forecast.id, f.admin), 200);
    assert.equal(admin.rows[0]?.completedEstimate, 93);
    await response(await get(forecast.id, f.outsider), 404);
    await response(await f.request(f.admin, '/dashboards', 'POST', {
      name: 'Версия другого проекта', widgets: [{...forecast, versionId: randomUUID()}],
    }), 404);
  });
  await f.db.pool.query('UPDATE release_versions SET archived=true WHERE id=$1', [versionId]);
  assert.deepEqual((await response<DashboardWidgetData>(await get(roadmap.id), 200)).rows, []);
  await response(await get(forecast.id), 404);
});

test('the release forecast honors the selected Scrum board filter and column mapping and skips subtasks', async t => {
  const f = await fixture(t);
  const versionId = await f.version('Весеннее расписание складов', 1);
  const planned = await f.issue('Обновить расписание склада на юге', 'todo', 6);
  const finished = await f.issue('Подписать график приема грузов', 'done', 3);
  const outside = await f.issue('Обновить расписание склада на севере', 'todo', 12);
  const child = await f.issue('Уточнить окно на терминале', 'done', 90);
  await f.db.pool.query(
    `UPDATE issues SET parent_id=$2,
      type_id=(SELECT id FROM issue_types WHERE project_id=$3 AND subtask ORDER BY position,id LIMIT 1)
      WHERE id=$1`, [child.id, finished.id, f.main.id],
  );
  await f.db.pool.query(
    `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT $1,id,'fixVersions',$2 FROM unnest($3::uuid[]) id`,
    [f.main.id, versionId, [planned.id, finished.id, outside.id, child.id]],
  );
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Работа южной смены', q: 'project = SHIP AND key != "' + outside.key + '"', share: {kind: 'all'},
  }), 201);
  await f.db.pool.query('UPDATE boards SET filter_id=$2 WHERE id=$1', [f.boardId, filter.id]);
  const project = f.widget('versionReport', {projectId: f.main.id, versionId});
  const board = f.widget('versionReport', {projectId: f.main.id, versionId, boardId: f.boardId});
  const get = await f.dashboard([project, board]);
  const estimates = async (id: string) => {
    const {rows: [row]} = await response<DashboardWidgetData>(await get(id), 200);
    return [row?.totalEstimate, row?.completedEstimate, row?.inProgress, row?.done, row?.projectedDate];
  };
  assert.deepEqual((await estimates(project.id)).slice(0, 4), [21, 3, 0, 1]);
  assert.deepEqual(await estimates(board.id), [9, 3, 0, 1, f.clock.forecast]);
  await f.db.pool.query(
    `UPDATE board_column_statuses m SET column_id=(SELECT id FROM board_columns WHERE board_id=$1 AND position=1)
      FROM issue_statuses s WHERE m.board_id=$1 AND m.status_id=s.id AND s.category='done'`, [f.boardId],
  );
  assert.deepEqual(await estimates(board.id), [9, 0, 1, 0, null]);
});

test('Wallboard merges ranked previews across statuses with an exact visible column count', async t => {
  const f = await fixture(t);
  await f.db.pool.query("UPDATE boards SET kind='kanban' WHERE id=$1", [f.boardId]);
  const {rows: [mapping]} = await f.db.pool.query<{columnId: string; statusId: string}>(
    `UPDATE board_column_statuses m SET column_id=(SELECT id FROM board_columns WHERE board_id=$1 AND position=0)
      FROM issue_statuses s WHERE m.board_id=$1 AND m.status_id=s.id AND s.category='in_progress'
      RETURNING m.column_id AS "columnId",m.status_id AS "statusId"`, [f.boardId],
  );
  const first = await f.issue('Спланировать отправку партии', 'todo', 3);
  await f.db.pool.query(
    `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT project_id,n,type_id,CASE WHEN n%2=0 THEN $2 ELSE status_id END,priority_id,title||' №'||n,author_id
      FROM issues CROSS JOIN generate_series(2,48) n WHERE id=$1`, [first.id, mapping!.statusId],
  );
  await f.db.pool.query(
    `WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
      VALUES ($1,'Только закрытое распределение',ARRAY['role:admin']) RETURNING id)
      UPDATE issues SET security_level_id=level.id FROM level WHERE project_id=$1 AND number=2`, [f.main.id],
  );
  const widget = f.widget('agileWallboard', {boardId: f.boardId});
  const get = await f.dashboard([widget]);
  const data = await response<DashboardWidgetData>(await get(widget.id), 200);
  const column = data.rows.filter(row => row.columnId === mapping!.columnId);
  assert.deepEqual(column.map(row => row.key), [1,...Array.from({length: 19}, (_, index) => index+3)].map(n => 'SHIP-' + n));
  assert.deepEqual([...new Set(column.map(row => row.count))], [47]);
  assert.ok(data.truncated);
});

test('Calendar finds visible matches after a full prefix of restricted issues', async t => {
  const f = await fixture(t);
  const hidden = await f.issue('Недоступная накладная', 'todo', 2, true);
  const visible = await f.issue('Доступная накладная с более поздним сроком', 'todo', 2);
  const {rows: [date]} = await f.db.pool.query<{month: string}>(
    `UPDATE issues SET due_date=date_trunc('month',current_date)::date+4 WHERE id=$1
      RETURNING to_char(due_date,'YYYY-MM') AS month`, [visible.id],
  );
  await f.db.pool.query(
    `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,security_level_id,due_date)
      SELECT project_id,n,type_id,status_id,priority_id,title||' №'||n,author_id,security_level_id,date_trunc('month',current_date)::date+1
      FROM issues CROSS JOIN generate_series(3,1040) n WHERE id=$1`, [hidden.id],
  );
  await f.db.pool.query('UPDATE issues SET due_date=NULL WHERE id=$1', [hidden.id]);
  const widget = f.widget('calendar', {source: {kind: 'tql', q: 'project = SHIP'}, includeVersions: false});
  const get = await f.dashboard([widget]);
  const data = await response<DashboardWidgetData>(await get(widget.id, f.viewer, '?month=' + date!.month), 200);
  assert.deepEqual(data.rows.map(row => row.key), [visible.key]);
  assert.equal(data.truncated, false);
  const management = await response<DashboardWidgetData>(await get(widget.id, f.admin, '?month=' + date!.month), 200);
  assert.equal(management.rows.length, 200);
  assert.equal(management.rows[0]?.key, 'SHIP-3');
  assert.ok(management.truncated);
});

test('Calendar reads crowded months, the last month and same-day releases after issues from the source', async t => {
  const f = await fixture(t);
  const hidden = await f.issue('Недоступная накладная', 'todo', 2, true);
  const copies = (from: number, to: number, due: string, visible: boolean) => f.db.pool.query(
    `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,security_level_id,due_date)
      SELECT project_id,n,type_id,status_id,priority_id,'Поставка №'||n,author_id,
        CASE WHEN $4 THEN NULL ELSE security_level_id END,$5::date
      FROM issues CROSS JOIN generate_series($2::int,$3::int) n WHERE id=$1`, [hidden.id, from, to, visible, due]);
  await copies(10, 1200, '9999-12-02', false);
  await copies(1201, 1201, '9999-12-20', true);
  await copies(2000, 2874, '2031-05-03', false);
  await copies(2875, 3024, '2031-05-03', true);
  await copies(3025, 3084, '2031-05-03', true);
  await f.db.pool.query(
    `INSERT INTO release_versions(project_id,name,release_date,position)
      SELECT $1,'Выпуск '||n,'2031-05-03',n FROM generate_series(1,51) n`, [f.main.id]);
  const calendar = f.widget('calendar', {source: {kind: 'tql', q: 'project = SHIP ORDER BY created DESC'}});
  const get = await f.dashboard([calendar]);
  const last = await response<DashboardWidgetData>(await get(calendar.id, f.viewer, '?month=9999-12'), 200);
  assert.deepEqual([last.rows.map(row => row.key), last.truncated], [['SHIP-1201'], false]);
  const restricted = await response<DashboardWidgetData>(await get(calendar.id, f.admin, '?month=9999-12'), 200);
  assert.deepEqual([restricted.rows.length, restricted.rows[0]?.key, restricted.truncated], [200, 'SHIP-10', true]);
  const may = await response<DashboardWidgetData>(await get(calendar.id, f.viewer, '?month=2031-05'), 200);
  assert.deepEqual(may.rows.map(row => row.kind === 'issue' ? row.key : row.kind),
    Array.from({length: 200}, (_, index) => 'SHIP-' + (2875 + index)));
  assert.ok(may.truncated);
});

test('Calendar date fields honor local midnights, visibility and an issue edited across a month boundary', async t => {
  const f = await fixture(t);
  const visible = await f.issue('Проверить накладную перед выдачей', 'done', 2);
  const hidden = await f.issue('Проверка из закрытой очереди', 'done', 3, true);
  await f.db.pool.query("UPDATE users SET time_zone='America/Havana' WHERE id=$1", [f.viewer.id]);
  // The November 2020 daylight-saving change repeated midnight in Havana.
  await f.db.pool.query(`UPDATE issues SET created_at='2020-11-01 04:15Z',updated_at='2020-11-01 04:15Z',
    resolved_at='2020-11-01 04:15Z' WHERE id=ANY($1::uuid[])`, [[visible.id, hidden.id]]);
  const {rows: [date, datetime]} = await f.db.pool.query<{id: string}>(`INSERT INTO customfield_definitions(name,kind,owner_project_id)
    VALUES ('Дата получения','date',$1),('Время выдачи','datetime',$1) RETURNING id`, [f.main.id]);
  await f.db.pool.query(`INSERT INTO customfield_values(issue_id,field_id,value,date_value,time_value)
    SELECT id,$2::uuid,to_jsonb('2020-11-01'::text),DATE '2020-11-01',NULL FROM issues WHERE id=ANY($1::uuid[])
    UNION ALL SELECT id,$3::uuid,to_jsonb(updated_at),NULL,updated_at FROM issues WHERE id=ANY($1::uuid[])`,
  [[visible.id, hidden.id], date!.id, datetime!.id]);
  const widgets = ['created', 'resolved', 'updated', `cf[${date!.id}]`, `cf[${datetime!.id}]`].map(dateField =>
    f.widget('calendar', {dateField, includeVersions: false, source: {kind: 'tql', q: 'project = SHIP'}}));
  const get = await f.dashboard(widgets);
  const read = async (id: string, month: string) => (await response<DashboardWidgetData>(await get(id, f.viewer, '?month=' + month), 200))
    .rows.map(row => [row.key, row.day]);
  for (const {id} of widgets) assert.deepEqual(await read(id, '2020-11'), [[visible.key, '2020-11-01']]);

  const updated = widgets[2]!.id;
  await f.db.pool.query("UPDATE issues SET updated_at='2020-12-01 00:15Z' WHERE id=$1", [visible.id]);
  assert.deepEqual(await read(updated, '2020-11'), [[visible.key, '2020-11-30']]);
  await f.db.pool.query("UPDATE issues SET updated_at='2020-12-01 17:00Z' WHERE id=$1", [visible.id]);
  assert.deepEqual(await read(updated, '2020-11'), []);
  assert.deepEqual(await read(updated, '2020-12'), [[visible.key, '2020-12-01']]);
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE id=$1', [visible.id]);
  assert.deepEqual(await read(updated, '2020-12'), []);
  await f.db.pool.query('UPDATE issues SET archived_at=NULL WHERE id=$1', [visible.id]);
  assert.deepEqual(await read(updated, '2020-12'), [[visible.key, '2020-12-01']]);
});
