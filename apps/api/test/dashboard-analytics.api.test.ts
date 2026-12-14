import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Dashboard, DashboardData, Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

const source = { kind: 'tql', q: 'project = SHIP' };
const period = { days: 14, interval: 'day' };
const gadget = (kind: string, config: Record<string, unknown> = {}) => ({
  id: randomUUID(), column: 0, kind, source, ...config,
});

test('dashboard metrics count status visits, keep fractional response times, and omit hidden issues', async t => {
  const f = await issueFixture(t);
  const {rows: [clock]} = await f.db.pool.query<{base: string; resolved: string; opened: string; ageHours: number}>(
    `SELECT d::text AS base, (d-2)::text AS resolved, (d-6)::text AS opened,
      (extract(epoch FROM ((d-1)::timestamp AT TIME ZONE 'Europe/Athens')
        - ((d-6)::timestamp AT TIME ZONE 'Europe/Athens'))/3600)::float8 AS "ageHours"
      FROM (SELECT (now() AT TIME ZONE 'Europe/Athens')::date AS d) t`,
  );
  const {statuses: [todo, working, done]} = await response<{statuses: {id: string}[]}>(
    await f.request(f.admin, f.options), 200,
  );
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=ANY($1::uuid[])", [[f.admin.id, f.member.id]]);
  const [open, reworked, direct, hidden] = await Promise.all([
    'Уточнить состав возвратной накладной',
    'Перепроверить выгрузку и провести сверку',
    'Подписать маршрут перед передачей смены',
    'Конфиденциальный маршрут ночной смены',
  ].map(title => f.request(f.admin, f.list, 'POST', { title }).then(result => response<Issue>(result, 201))));

  await f.db.pool.query(
    `UPDATE issues SET created_at=(($1::date-6)::timestamp AT TIME ZONE 'Europe/Athens'),
      due_date=$1::date-2 WHERE id=$2`,
    [clock!.base, open!.id],
  );
  await f.db.pool.query(
    `UPDATE issues SET created_at=(($1::date-5+time '04:00') AT TIME ZONE 'Europe/Athens'),
      resolved_at=(($1::date-5+time '04:00') AT TIME ZONE 'Europe/Athens')+interval '72 hours', workflow_resolution='done',
      status_id=$3 WHERE id=ANY($2::uuid[])`,
    [clock!.base, [reworked!.id, direct!.id], done!.id],
  );
  await f.db.pool.query(
    `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,i.author_id,'statusId',to_jsonb(v.from_status),to_jsonb(v.to_status),i.created_at+v.hours*interval '1 hour'
      FROM issues i CROSS JOIN (VALUES ($2::uuid,$3::uuid,24),($3,$2,36),($2,$3,48),($3,$4,60)) v(from_status,to_status,hours)
      WHERE i.id=$1`,
    [reworked!.id, todo!.id, working!.id, done!.id],
  );
  await f.db.pool.query(
    `WITH level AS (
      INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,'Только руководитель',ARRAY['role:admin']) RETURNING id
    ) UPDATE issues SET security_level_id=level.id,
      created_at=(($2::date-6)::timestamp AT TIME ZONE 'Europe/Athens'), due_date=$2::date-2
      FROM level WHERE issues.id=$3`,
    [f.main.id, clock!.base, hidden!.id],
  );
  await f.db.pool.query(
    `INSERT INTO issue_comments(issue_id,author_id,body,created_at)
      SELECT i.id,v.author_id,'Проверена накладная для межскладской доставки',i.created_at+v.minutes*interval '1 minute'
      FROM issues i JOIN (VALUES ($1::uuid,$3::uuid,5),($1,$4,30),($1,$5,90),($2,$4,300)) v(issue_id,author_id,minutes)
      ON i.id=v.issue_id`,
    [open!.id, hidden!.id, f.admin.id, f.member.id, f.viewer.id],
  );
  await f.db.pool.query('INSERT INTO issue_votes(issue_id,user_id) VALUES ($1,$2),($1,$3),($4,$2)',
    [open!.id, f.member.id, f.viewer.id, hidden!.id]);

  const widgets = [
    gadget('averageAge', { ...period, unit: 'hours' }),
    gadget('averageTimeInStatus', { ...period, statusId: working!.id }),
    gadget('averageTimesInStatus', { ...period, statusId: working!.id }),
    gadget('bubble', { days: 14, sizeBy: 'votes' }),
    gadget('recentlyCreated', period),
    gadget('resolutionTime', period),
    gadget('timeSince', { ...period, dateField: 'due' }),
    gadget('timeToFirstResponse', period),
    gadget('resolutionTime', { ...period, unit: 'hours' }),
  ];
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Графики качества обработки маршрутов', share: { kind: 'all' }, widgets,
  }), 201);
  const path = '/dashboards/' + dashboard.id;
  const data = await response<DashboardData>(await f.request(f.member, path + '/data'), 200);
  assert.ok(data.widgets.every(widget => !widget.error));
  const [age, time, visits, bubble, created, resolution, since, first] = data.widgets;
  assert.deepEqual(age?.rows.find(row => row.day === clock!.resolved),
    {day: clock!.resolved, value: clock!.ageHours, count: 1});
  assert.deepEqual(time?.rows.find(row => row.day === clock!.resolved), {day: clock!.resolved, value: 0.5, count: 2});
  assert.deepEqual(visits?.rows.find(row => row.day === clock!.resolved), {day: clock!.resolved, value: 1, count: 2});
  assert.deepEqual(bubble?.rows.map(({key, comments, participants, votes, size}) => [key, comments, participants, votes, size]),
    [[open!.key, 3, 3, 2, 2]]);
  assert.deepEqual(created?.rows.find(row => row.day === clock!.opened),
    {day: clock!.opened, created: 1, resolved: 0, unresolved: 1});
  assert.deepEqual(resolution?.rows.find(row => row.day === clock!.resolved), {day: clock!.resolved, value: 3, count: 2});
  assert.deepEqual(data.widgets[8]?.rows.find(row => row.day === clock!.resolved), {day: clock!.resolved, value: 72, count: 2});
  assert.deepEqual(since?.rows.find(row => row.day === clock!.resolved), {day: clock!.resolved, count: 1});
  assert.deepEqual(first?.rows.find(row => row.day === clock!.opened), {day: clock!.opened, value: 0.5, count: 1});
  assert.ok(!JSON.stringify(data).includes(hidden!.title));

  const admin = await response<DashboardData>(await f.request(f.admin, path + '/data'), 200);
  assert.equal(admin.widgets[3]?.rows.length, 2);
  assert.equal(admin.widgets[7]?.rows.find(row => row.day === clock!.opened)?.value, 2.75);
  const outsider = await response<DashboardData>(await f.request(f.outsider, path + '/data'), 200);
  assert.equal(outsider.widgets[1]?.error?.code, 'NOT_FOUND');
  assert.deepEqual(outsider.widgets[3]?.rows, []);
  assert.ok(outsider.widgets[7]?.rows.every(row => row.count === 0 && row.value === null));

  await f.db.pool.query('DELETE FROM issue_comments WHERE issue_id=$1 AND author_id=$2', [open!.id, f.member.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE id=$1', [hidden!.id]);
  const updated = await response<DashboardData>(await f.request(f.member, path + '/data'), 200);
  assert.equal(updated.widgets[3]?.rows.length, 2);
  assert.equal(updated.widgets[7]?.rows.find(row => row.day === clock!.opened)?.value, 3.25);
});

test('analytics rejects malformed settings and conceals non-visible status references', async t => {
  const f = await issueFixture(t);
  const path = '/dashboards';
  const name = 'Распределение по этапам обработки';
  for (const widget of [
    gadget('averageTimeInStatus', { ...period, statusId: 'мусор' }),
    gadget('averageAge', { ...period, days: 366 }),
    gadget('bubble', { days: 14, sizeBy: 'unknown' }),
    gadget('timeSince', { ...period, dateField: 'unknown' }),
  ]) await response(await f.request(f.admin, path, 'POST', {name, widgets: [widget]}), 400);

  const inaccessibleProject = await f.project('VAULT');
  const {rows: [status]} = await f.db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='in_progress'", [inaccessibleProject.id],
  );
  const widget = gadget('averageTimeInStatus', { ...period, statusId: status!.id, source: {kind: 'tql', q: ''} });
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name, share: {kind: 'all'}, widgets: [widget],
  }), 201);
  const url = path + '/' + dashboard.id + '/widgets/' + widget.id;
  await response(await f.request(f.admin, url), 200);
  const inaccessible = await response(await f.request(f.member, url), 404);
  const missing = await response(await f.request(f.member, path + '/' + dashboard.id + '/widgets/' + randomUUID()), 404);
  assert.deepEqual(inaccessible, missing);
  const errors = [];
  for (const statusId of [status!.id, randomUUID()]) {
    const candidate = { ...widget, statusId };
    const rejected = await f.request(f.member, path, 'POST', {name, widgets: [candidate]});
    errors.push(await response(rejected, 404));
  }
  assert.deepEqual(errors[0], errors[1]);
});

test('bubble chart reaches older matches past a full prefix of newer restricted issues', async t => {
  const f = await issueFixture(t);
  const first = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить накладную перед отправкой', labels: ['осмотр'],
  }), 201);
  const second = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить пломбы на контейнере', labels: ['осмотр'],
  }), 201);
  await f.db.pool.query(
    `UPDATE issues SET created_at=now() - CASE WHEN id=$1 THEN interval '1 day' ELSE interval '2 days' END
     WHERE id=ANY($2::uuid[])`, [first.id, [first.id, second.id]],
  );
  await f.db.pool.query(
    `WITH level AS (
       INSERT INTO permission_levels(project_id,name,principals)
       VALUES ($1,'Только начальник склада',ARRAY['role:admin']) RETURNING id
     )
     INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,security_level_id,labels,created_at)
     SELECT i.project_id,100+n,i.type_id,i.status_id,i.priority_id,'Закрытая накладная '||n,
       i.author_id,level.id,i.labels,now()-n*interval '1 second'
     FROM issues i CROSS JOIN level CROSS JOIN generate_series(1,1700) n
     WHERE i.id=$2`, [f.main.id, first.id],
  );
  const widget = gadget('bubble', {
    days: 14, sizeBy: 'participants', source: {kind: 'tql', q: 'project = SHIP AND labels = "осмотр"'},
  });
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Открытые осмотры', share: {kind: 'all'}, widgets: [widget],
  }), 201);
  const path = '/dashboards/' + dashboard.id + '/widgets/' + widget.id;
  const rows = async (actor: typeof f.member) =>
    (await response<{rows: {key: string}[]}>(await f.request(actor, path), 200)).rows;
  assert.deepEqual((await rows(f.member)).map(({key}) => key), [first.key, second.key]);
  const admin = await rows(f.admin);
  assert.equal(admin.length, 200);
  assert.equal(admin[0]?.key, 'SHIP-101');
  assert.equal(admin.at(-1)?.key, 'SHIP-300');
});

test('status charts include the closing workflow transition recorded after the resolution timestamp', async t => {
  const f = await issueFixture(t);
  const {statuses: [todo, , done]} = await response<{statuses: {id: string}[]}>(await f.request(f.admin, f.options), 200);
  const item = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Утвердить отгрузку без промежуточной проверки'}), 201);
  await f.db.pool.query("UPDATE issues SET created_at=clock_timestamp()-interval '4 hours' WHERE id=$1", [item.id]);
  await response(await f.request(f.member, '/issues/' + item.key, 'PATCH', {statusId: done!.id}), 200);

  const widgets = [
    gadget('averageTimeInStatus', { ...period, statusId: todo!.id }),
    gadget('averageTimesInStatus', { ...period, statusId: todo!.id }),
    gadget('averageTimesInStatus', { ...period, statusId: done!.id }),
  ];
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Проверка времени закрытия', share: {kind: 'all'}, widgets,
  }), 201);
  const data = await response<DashboardData>(await f.request(f.member, '/dashboards/' + dashboard.id + '/data'), 200);
  const metrics = data.widgets.map(widget => widget.rows.find(row => row.count === 1)?.value);
  assert.ok(typeof metrics[0] === 'number' && metrics[0] >= 4 / 24 && metrics[0] < 4.1 / 24);
  assert.deepEqual(metrics.slice(1), [1, 1]);
});

test('issue counts by date use local day boundaries and exclude hidden issues', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверить срок выдачи накладной'}), 201);
  const {rows: [clock]} = await f.db.pool.query<{previous: string; local: string}>(
    `SELECT (today-1)::text AS previous,today::text AS local FROM (
      SELECT (now() AT TIME ZONE 'Europe/Athens')::date-1 AS today
    ) d`,
  );
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.member.id]);
  await f.db.pool.query("UPDATE users SET time_zone='UTC' WHERE id=$1", [f.admin.id]);
  const {rows: [date, datetime]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO customfield_definitions(name,kind,owner_project_id)
    VALUES ('Плановая дата выдачи','date',$1),('Фактическая проверка','datetime',$1) RETURNING id`,
  [f.main.id]);
  await f.db.pool.query(`
    INSERT INTO customfield_values(issue_id,field_id,value,date_value,time_value) VALUES
      ($1,$2,to_jsonb($4::text),$4::date,NULL),
      ($1,$3,to_jsonb((($5::date+time '00:15') AT TIME ZONE 'Europe/Athens')::text),NULL,
        ($5::date+time '00:15') AT TIME ZONE 'Europe/Athens')`,
  [issue.id, date!.id, datetime!.id, clock!.previous, clock!.local]);
  const widgets = [date, datetime].map(field => gadget('timeSince', { ...period, dateField: 'cf[' + field!.id + ']' }));
  widgets.push(gadget('timeSince', { ...period, dateField: 'cf[' + date!.id + ']', cumulative: true }));
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Календарь проверок', share: {kind: 'all'}, widgets,
  }), 201);
  const url = '/dashboards/' + dashboard.id + '/data';
  const data = async (actor: typeof f.member) => response<DashboardData>(await f.request(actor, url), 200);
  const dates = async (actor: typeof f.member) => (await data(actor))
    .widgets.slice(0, 2).map(widget => widget.rows.filter(row => row.count).map(row => row.day));
  assert.deepEqual(await dates(f.member), [[clock!.previous], [clock!.local]]);
  assert.deepEqual(await dates(f.admin), [[clock!.previous], [clock!.previous]]);
  assert.deepEqual((await data(f.member)).widgets[2]?.rows.slice(-4).map(row => row.count), [0, 1, 1, 1]);
  assert.deepEqual((await data(f.outsider)).widgets.map(widget => widget.error?.code), ['NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND']);
  const invalid = { ...widgets[0], dateField: 'cf[' + randomUUID() + ']' };
  await response(await f.request(f.admin, '/dashboards', 'POST', {name: 'Неизвестная дата', widgets: [invalid]}), 404);
});
