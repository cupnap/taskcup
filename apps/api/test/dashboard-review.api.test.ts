import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {systemDashboardId, type Dashboard, type DashboardData, type DashboardWidgetData, type Issue} from '@taskcup/shared';
import {EntityTools} from '../src/modules/mcp/entity-tools';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';

const path = '/dashboards';
const source = {kind: 'tql', q: 'project = SHIP'};
const widget = (kind: string, settings: object = {}) => ({kind, id: randomUUID(), column: 0, ...settings});
const retryable = {code: 'DASHBOARD_WIDGET_UNAVAILABLE', message: 'Не удалось загрузить виджет.'};

test('a timed-out gadget leaves unrelated dashboard gadgets available', async t => {
  const f = await issueFixture(t);
  const slow = widget('timeToFirstResponse', {source, days: 30, interval: 'week'});
  const fast = widget('introduction', {text: 'Сводка для ночной смены'});
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {name: 'Сводка', widgets: [slow, fast]}), 201);
  const url = path + '/' + dashboard.id;
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE issue_comments IN ACCESS EXCLUSIVE MODE');
    assert.deepEqual((await response<DashboardWidgetData>(await f.request(f.admin, url + '/widgets/' + fast.id), 200)).rows,
      [{text: 'Сводка для ночной смены'}]);
    const data = await response<DashboardData>(await f.request(f.admin, url + '/data'), 200);
    assert.deepEqual(data.widgets[0]?.error, {...retryable, status: 503});
    assert.deepEqual(await response(await f.request(f.admin, url + '/widgets/' + slow.id), 503), {error: retryable});
    assert.deepEqual(data.widgets[1]?.rows, [{text: 'Сводка для ночной смены'}]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const recovered = await response<DashboardData>(await f.request(f.admin, url + '/data'), 200);
  assert.ok(recovered.widgets.every(item => !item.error));
});

test('dashboard data under a migration lock fails fast like each of its gadgets', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Склад', labels: ['склад']}), 201);
  const labels = widget('labels', {source});
  const note = widget('introduction', {text: 'Ночная смена'});
  const dashboard = await response<Dashboard>(await f.request(f.member, path, 'POST', {name: 'Смена', widgets: [labels, note]}), 201);
  const url = path + '/' + dashboard.id;
  const unavailable = {error: retryable};
  for (const table of ['issues', 'dashboards']) {
    const blocker = await f.db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      const started = performance.now();
      const res = await f.request(f.member, url + '/data');
      const elapsed = performance.now() - started;
      const body: unknown = await res.json();
      t.diagnostic(`${table}: ${res.status} in ${elapsed.toFixed()} ms ${JSON.stringify(body)}`);
      assert.deepEqual([res.status, body], [503, unavailable], table);
      assert.ok(elapsed < 1000, `${table}: ${elapsed.toFixed()} ms`);
      for (const gadget of [labels, note])
        assert.deepEqual(await response(await f.request(f.member, url + '/widgets/' + gadget.id), 503), unavailable);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const recovered = await response<DashboardData>(await f.request(f.member, url + '/data'), 200);
    assert.deepEqual(recovered.widgets.map(item => [item.id, item.error]), [[labels.id, undefined], [note.id, undefined]]);
  }
  await response(await f.request(f.member, path + '/' + randomUUID() + '/data'), 404);
});

test('OpenAPI documents the dashboard data 503 response', async t => {
  const f = await issueFixture(t);
  type Operation = {get: {responses: Record<string, unknown>}};
  const {paths} = await response<{paths: Record<string, Operation>}>(await fetch(f.base + '/openapi.json'), 200);
  assert.ok(paths['/dashboards/{dashboardId}/data']?.get.responses['503']);
});

test('favorite-filter counts are optional, scoped and exact for positive and negative label predicates', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Видимый рейс', labels: ['ночная смена']}), 201);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Без метки'}), 201);
  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Секретный рейс', labels: ['ночная смена']}), 201);
  await f.db.pool.query(
    `WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
      VALUES ($1,'Начальник смены',ARRAY['role:admin']) RETURNING id)
      UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, hidden.id]);
  for (const [name, q] of [
    ['А · С меткой', 'project = SHIP AND labels = "ночная смена" ORDER BY created DESC'],
    ['Б · Без метки', 'project = SHIP AND NOT labels = "ночная смена" ORDER BY created DESC'],
    ['В · Свой запрос', 'project = SHIP AND created <= now()'],
  ]) {
    const filter = await response<{id: string}>(await f.request(f.member, '/query/filters', 'POST', {name, q}), 201);
    await response(await f.request(f.member, '/query/filters/' + filter.id, 'PATCH', {favorite: true}), 200);
  }
  const base = widget('favoriteFilters', {showIssueCount: false});
  const counted = widget('favoriteFilters');
  const plain = await response<Dashboard>(await f.request(f.member, path, 'POST', {name: 'Без счётчиков', widgets: [base]}), 201);
  const data = await response<DashboardData>(await f.request(f.member, path + '/' + plain.id + '/data'), 200);
  assert.equal(data.widgets[0]?.rows.length, 3);
  assert.ok(data.widgets[0]?.rows.every(row => !('count' in row)));
  const dashboard = await response<Dashboard>(await f.request(f.member, path, 'POST', {name: 'Со счётчиками', widgets: [counted]}), 201);
  const result = await response<DashboardWidgetData>(await f.request(f.member, path + '/' + dashboard.id + '/widgets/' + counted.id), 200);
  assert.deepEqual(result.rows.map(row => row.count), [null, null, null]);
  const counts = await Promise.all(result.rows.map(async row => response<{count: number}>(
    await f.request(f.member, path + '/' + dashboard.id + '/widgets/' + counted.id + '/filters/' + row.id + '/count'), 200)));
  assert.deepEqual(counts.map(row => row.count), [1, 1, 2]);
  const suffix = '/filters/' + result.rows[0]!.id + '/count';
  const unavailable = await response(await f.request(f.member, path + '/' + dashboard.id + '/widgets/' + counted.id + '/filters/' + randomUUID() + '/count'), 404);
  assert.deepEqual(await response(await f.request(f.member, path + '/' + plain.id + '/widgets/' + base.id + suffix), 404), unavailable);
  assert.deepEqual(await response(await f.request(f.viewer, path + '/' + dashboard.id + '/widgets/' + counted.id + suffix), 404), unavailable);
  await response(await f.request(f.member, path + '/' + dashboard.id + '/widgets/' + counted.id + '/filters/мусор/count'), 400);
  await response(await f.request(f.member, '/query/filters/' + result.rows[0]!.id, 'PATCH', {favorite: false}), 200);
  assert.deepEqual(await response(await f.request(f.member, path + '/' + dashboard.id + '/widgets/' + counted.id + suffix), 404), unavailable);
});

test('favorite-filter counts cap broad queries and isolate a blocked filter', async t => {
  const f = await issueFixture(t);
  const project = await seedPerfIssues(f.db.pool, 'CARGO', 1200);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [project.id, f.viewer.id]);
  const queries = [
    'project = CARGO AND issue IN votedIssues()',
    'project = CARGO ORDER BY created DESC',
    'project = CARGO AND assignee = currentUser()',
    'project = CARGO AND labels = "доставка" ORDER BY updated',
  ];
  for (const [index, q] of queries.entries()) {
    const filter = await response<{id: string}>(await f.request(f.viewer, '/query/filters', 'POST', {name: 'Грузы ' + index, q}), 201);
    await response(await f.request(f.viewer, '/query/filters/' + filter.id, 'PATCH', {favorite: true}), 200);
  }
  const gadget = widget('favoriteFilters', {showIssueCount: true});
  const dashboard = await response<Dashboard>(await f.request(f.viewer, path, 'POST', {name: 'Грузы', widgets: [gadget]}), 201);
  const url = path + '/' + dashboard.id + '/widgets/' + gadget.id;
  const list = await response<DashboardWidgetData>(await f.request(f.viewer, url), 200);
  const countAt = (index: number) => f.request(f.viewer, url + '/filters/' + list.rows[index]!.id + '/count');
  const count = async (index: number) => (await response<{count: number | string}>(await countAt(index), 200)).count;
  assert.deepEqual(await Promise.all([0, 1, 2, 3].map(count)), [0, '1000+', 0, 800]);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE issue_votes IN ACCESS EXCLUSIVE MODE');
    const [blocked, ...available] = await Promise.all([countAt(0), ...[1, 2, 3].map(count)] as const);
    assert.deepEqual(await response(blocked, 503), {
      error: retryable,
    });
    assert.deepEqual(available, ['1000+', 0, 800]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert.equal(await count(0), 0);
});

test('copies retain an inaccessible gadget without disclosing hidden source identifiers', async t => {
  const f = await issueFixture(t);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST',
    {name: 'Закрытый фильтр', q: source.q}), 201);
  const project = await f.project('CONF');
  const hidden = widget('labels', {source: {kind: 'filter', id: filter.id}});
  const restricted = widget('roadMap', {projectId: project.id, days: 30});
  const visible = widget('introduction', {text: 'Общая памятка'});
  const original = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Общая сводка', share: {kind: 'all'}, widgets: [hidden, restricted, visible],
  }), 201);
  const copied = await response<Dashboard>(await f.request(f.viewer, path + '/' + original.id + '/copy', 'POST', {name: 'Моя сводка'}), 201);
  assert.equal(copied.widgets.length, 3);
  for (const secret of [filter.id, project.id]) assert.ok(!JSON.stringify(copied).includes(secret));
  const url = path + '/' + copied.id + '/widgets/';
  const missing = await response(await f.request(f.viewer, url + randomUUID()), 404);
  for (const item of copied.widgets.slice(0, 2))
    assert.deepEqual(await response(await f.request(f.viewer, url + item.id), 404), missing);
  assert.deepEqual((await response<DashboardWidgetData>(await f.request(f.viewer, url + copied.widgets[2]!.id), 200)).rows,
    [{text: 'Общая памятка'}]);
});

test('twelve blocked gadgets leave twelve fast gadgets, search and PATCH available', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Рейс со склада', labels: ['склад']}), 201);
  const slow = Array.from({length: 12}, (_, n) => widget(n % 2 ? 'watched' : 'voted', {source}));
  const fast = Array.from({length: 12}, (_, n) => n % 3
    ? widget('labels', {source}) : widget('introduction', {text: 'Смена ' + n}));
  const dashboard = await response<Dashboard>(await f.request(f.member, path, 'POST', {
    name: 'Двадцать четыре гаджета', widgets: [...slow, ...fast],
  }), 201);
  const url = path + '/' + dashboard.id;
  const search = '/query/search?' + new URLSearchParams({q: source.q});
  await response(await f.request(f.member, search), 200);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE issue_votes, issue_watchers IN ACCESS EXCLUSIVE MODE');
    const pending = f.request(f.member, url + '/data');
    await delay(100);
    const started = performance.now();
    const searchResult = await f.request(f.member, search);
    const searchMs = performance.now() - started;
    const patchStarted = performance.now();
    const patchResult = await f.request(f.member, url, 'PATCH', {
      version: dashboard.version,
      widgets: [...dashboard.widgets.slice(0, -1), {...fast.at(-1)!, source: {kind: 'tql', q: 'project = SHIP AND labels = "склад"'}}],
    });
    const patchMs = performance.now() - patchStarted;
    const data = await response<DashboardData>(await pending, 200);
    const ready = data.widgets.filter(item => fast.some(gadget => gadget.id === item.id) && !item.error);
    t.diagnostic(`fast=${ready.length}/12, search=${searchMs.toFixed()}ms, PATCH=${patchMs.toFixed()}ms`);
    assert.equal(ready.length, 12);
    assert.ok(data.widgets.every(item => item.error?.status !== 429));
    assert.equal(searchResult.status, 200);
    assert.equal(patchResult.status, 200);
    assert.ok(Math.max(searchMs, patchMs) < 300);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('a saturated gadget queue reports unavailable and leaves the fourth cluster slot to search', async t => {
  const previous = process.env.QUERY_WAIT_TIMEOUT_MS;
  process.env.QUERY_WAIT_TIMEOUT_MS = '350';
  t.after(() => {
    if (previous === undefined) delete process.env.QUERY_WAIT_TIMEOUT_MS;
    else process.env.QUERY_WAIT_TIMEOUT_MS = previous;
  });
  const f = await issueFixture(t);
  const gadget = widget('labels', {source});
  const dashboard = await response<Dashboard>(await f.request(f.member, path, 'POST', {name: 'Передача смены', widgets: [gadget]}), 201);
  const url = path + '/' + dashboard.id;
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    for (let slot = 1; slot <= 3; slot++) {
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['taskcup:tql:' + slot + ':' + f.member.id]);
    }
    const [data, single, search] = await Promise.all([
      f.request(f.member, url + '/data'), f.request(f.member, url + '/widgets/' + gadget.id),
      f.request(f.member, '/query/count'),
    ]);
    assert.equal(search.status, 200);
    assert.equal((await response<DashboardData>(data, 200)).widgets[0]?.error?.code, 'DASHBOARD_WIDGET_UNAVAILABLE');
    assert.deepEqual(await response(single, 503), {
      error: retryable,
    });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await response(await f.request(f.member, url + '/widgets/' + gadget.id), 200);
});

test('all 24 copies survive project or filter revocation during source validation', async t => {
  const f = await issueFixture(t);
  const project = await f.project('CONF');
  const hidden = await f.project('HIDE');
  const outcomes: number[] = [];
  for (let round = 0; round < 24; round++) {
    const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
      name: 'График смены ' + round, q: source.q, share: {kind: 'all'},
    }), 201);
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer') ON CONFLICT DO NOTHING", [project.id, f.viewer.id]);
    const layout = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
      name: 'Общий график ' + round, share: {kind: 'all'}, widgets: [
        widget('labels', {source: {kind: 'filter', id: filter.id}}), widget('roadMap', {projectId: project.id, days: 30}),
        widget('roadMap', {projectId: hidden.id, days: 30}), widget('introduction', {text: 'Приёмка грузов'}),
      ],
    }), 201);
    const revoke = async () => {
      if (round % 2) {
        await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'private'}}), 200);
      } else {
        await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project.id, f.viewer.id]);
      }
    };
    const [res] = await Promise.all([
      f.request(f.viewer, path + '/' + layout.id + '/copy', 'POST', {name: 'Копия ' + round}),
      delay((round >> 1) % 6 * 4).then(revoke),
    ]);
    outcomes.push(res.status);
    if (res.status === 201) {
      const copy = await response<Dashboard>(res, 201);
      assert.equal(copy.widgets.length, 4);
      assert.equal(copy.widgets[2]?.kind, 'unavailable');
      assert.equal(copy.widgets[3]?.kind, 'introduction');
    }
  }
  t.diagnostic(`copies=${outcomes.filter(status => status === 201).length}/24`);
  assert.deepEqual(outcomes, Array(24).fill(201));
});

test('revoked filters, revoked projects, unavailable and absent gadgets return the same 404', async t => {
  const f = await issueFixture(t);
  const project = await f.project('CONF');
  const hidden = await f.project('HIDE');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [project.id, f.viewer.id]);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Фильтр склада', q: source.q, share: {kind: 'all'},
  }), 201);
  const layout = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Сводка доступов', share: {kind: 'all'}, widgets: [
      widget('labels', {source: {kind: 'filter', id: filter.id}}), widget('roadMap', {projectId: project.id, days: 30}),
      widget('roadMap', {projectId: hidden.id, days: 30}),
    ],
  }), 201);
  const copy = await response<Dashboard>(
    await f.request(f.viewer, path + '/' + layout.id + '/copy', 'POST', {name: 'Копия склада'}), 201);
  const url = path + '/' + copy.id;
  const single = (id: string) => f.request(f.viewer, url + '/widgets/' + id);
  for (const item of copy.widgets.slice(0, 2)) await response(await single(item.id), 200);
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'private'}}), 200);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project.id, f.viewer.id]);
  const expected = {code: 'NOT_FOUND', message: 'Ресурс не найден.'};
  for (const id of [...copy.widgets.map(item => item.id), randomUUID()])
    assert.deepEqual(await response(await single(id), 404), {error: expected});
  const data = await response<DashboardData>(await f.request(f.viewer, url + '/data'), 200);
  assert.deepEqual(data.widgets.map(item => item.error), copy.widgets.map(() => ({status: 404, ...expected})));
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'all'}}), 200);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [project.id, f.viewer.id]);
  for (const item of copy.widgets.slice(0, 2)) await response(await single(item.id), 200);
});

test('activity fills a sparse page with older visible events and hides restricted history references', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('HIDE');
  const wanted = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Принять опломбированный груз'}), 201);
  const other = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сменить тележки'}), 201);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin']
    WHERE action='board.view' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`, [f.main.id]);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at,reference_project_id)
    VALUES ($1,$2,'title','null','"Видимое изменение"',now()-interval '5 minutes',NULL),
           ($1,$2,'fixVersions','[]','[]',now()+interval '1 minute',$3),
           ($1,$2,'commentBody.'||gen_random_uuid(),'null','"Удалённый комментарий"',now()+interval '2 minutes',NULL),
           ($1,$2,'sprint','null','null',now()+interval '3 minutes',NULL)`,
  [wanted.id, f.admin.id, hidden.id]);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT $1,$2,'title','null',to_jsonb('Доставка №' || n),now()+n*interval '1 second' FROM generate_series(1,1700) n`,
  [other.id, f.admin.id]);
  const gadget = widget('activity', {source: {kind: 'tql', q: 'key = ' + wanted.key}, pageSize: 10});
  const layout = await response<Dashboard>(await f.request(f.viewer, path, 'POST', {name: 'Действия по приёмке', widgets: [gadget]}), 201);
  const activity = await response<DashboardWidgetData>(
    await f.request(f.viewer, path + '/' + layout.id + '/widgets/' + gadget.id), 200);
  assert.deepEqual(activity.rows.map(({key, field}) => [key, field]), [[wanted.key, 'created'], [wanted.key, 'title']]);
});

test('two dashboard tabs require a version and only one update based on the same version succeeds', async t => {
  const f = await issueFixture(t);
  const dashboard = await response<Dashboard>(await f.request(f.member, path, 'POST', {name: 'Две вкладки'}), 201);
  const url = path + '/' + dashboard.id;
  await response(await f.request(f.member, url + '/favorite', 'PUT', {favorite: true}), 200);
  await response(await f.request(f.member, path + '/default', 'PUT', {id: dashboard.id}), 200);
  assert.equal((await response<Dashboard>(await f.request(f.member, url), 200)).version, dashboard.version);
  const unversioned = await f.request(f.member, url, 'PATCH', {name: 'Редактирование без версии'});
  const [copy, ...results] = await Promise.all([
    f.request(f.member, url + '/copy', 'POST', {name: 'Копия второй вкладки'}),
    f.request(f.member, url, 'PATCH', {name: 'Вкладка А', version: dashboard.version}),
    f.request(f.member, url, 'PATCH', {columns: 3, version: dashboard.version}),
  ]);
  assert.equal((await response<Dashboard>(copy, 201)).version, 1);
  assert.equal(unversioned.status, 400);
  assert.deepEqual(results.map(item => item.status).sort(), [200, 409]);
  const saved = await response<Dashboard>(await f.request(f.member, url), 200);
  assert.equal(saved.version, dashboard.version + 1);
});

test('REST and MCP dashboard lists include the system dashboard', async t => {
  const f = await issueFixture(t);
  const {items} = await response<{items: Dashboard[]}>(await f.request(f.viewer, path), 200);
  assert.ok(items.some(item => item.id === systemDashboardId && item.system));
  const tool = f.app.get(EntityTools).tools.find(item => item.name === 'getDashboards')!;
  const result = await tool.run({id: f.viewer.id, sessionId: '', sysadmin: false}, {limit: 10}) as {items: {id: string}[]};
  assert.ok(result.items.some(item => item.id === systemDashboardId));
});

test('Calendar selects each date field in the reader time zone and rejects unknown fields', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.viewer.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Принять контейнеры'}), 201);
  await f.db.pool.query(`UPDATE issues SET due_date='2026-11-01',created_at='2026-11-02 22:30Z',
    updated_at='2026-11-04 22:30Z',resolved_at='2026-11-06 22:30Z' WHERE id=$1`, [issue.id]);
  const {rows: [field]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES ('Дата осмотра','date',$1) RETURNING id", [f.main.id]);
  await f.db.pool.query(`INSERT INTO customfield_values(issue_id,field_id,value,date_value)
    VALUES ($1,$2,'"2026-11-09"','2026-11-09')`, [issue.id, field!.id]);
  const widgets = ['due', 'created', 'updated', 'resolved', 'cf[' + field!.id + ']'].map(dateField =>
    widget('calendar', {dateField, source, includeVersions: false}));
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Календарь осмотров', share: {kind: 'all'}, widgets,
  }), 201);
  const days: unknown[] = [];
  for (const item of widgets) {
    const result = await response<DashboardWidgetData>(await f.request(f.viewer, path + '/' + dashboard.id + '/widgets/' + item.id + '?month=2026-11'), 200);
    days.push(...result.rows.map(row => row.day));
    assert.equal(result.rows[0]?.key, issue.key);
  }
  assert.deepEqual(days, [1, 3, 5, 7, 9].map(day => '2026-11-0' + day));
  await response(await f.request(f.admin, path, 'POST', {name: 'Несуществующее поле',
    widgets: [widget('calendar', {source, dateField: 'cf[' + randomUUID() + ']'})]}), 404);
});

test('Projects and Road Map show the selected visible projects', async t => {
  const f = await issueFixture(t);
  const other = await f.project('NORTH');
  const excluded = await f.project('SOUTH');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$3,'viewer'),($2,$3,'viewer')", [other.id, excluded.id, f.viewer.id]);
  const projectIds = [f.main.id, other.id];
  for (const project of [...projectIds, excluded.id]) {
    await f.db.pool.query(`INSERT INTO release_versions(project_id,name,release_date,position)
      VALUES ($1,'Выдача контейнеров',current_date+5,1)`, [project]);
  }
  const widgets = [widget('projects', {projectIds}), widget('roadMap', {projectIds, days: 30})];
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {name: 'Ближайшие выпуски', share: {kind: 'all'}, widgets}), 201);
  const data = await response<DashboardData>(await f.request(f.viewer, path + '/' + dashboard.id + '/data'), 200);
  assert.deepEqual(data.widgets[0]!.rows.map(row => row.id).sort(), [...projectIds].sort());
  assert.deepEqual(data.widgets[1]!.rows.map(row => row.projectId).sort(), [...projectIds].sort());
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [other.id, f.viewer.id]);
  const scoped = await response<DashboardData>(await f.request(f.viewer, path + '/' + dashboard.id + '/data'), 200);
  assert.deepEqual(scoped.widgets[0]!.rows.map(row => row.id), [f.main.id]);
  assert.deepEqual(scoped.widgets[1]!.rows.map(row => row.projectId), [f.main.id]);
});

test('share revocation and deletion race safely with reading, favoriting and copying a shared dashboard', async t => {
  const f = await issueFixture(t);
  const operations = [
    ['', 'GET', undefined],
    ['/data', 'GET', undefined],
    ['/copy', 'POST', {name: 'Личная копия'}],
    ['/favorite', 'PUT', {favorite: true}],
  ] as const;
  for (let round = 0; round < 4; round++) {
    const victim = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
      name: 'Передача смены ' + round, share: {kind: 'all'}, widgets: [widget('labels', {source})],
    }), 201);
    const url = path + '/' + victim.id;
    const statuses = await Promise.all([
      ...operations.map(([suffix, method, body]) => f.request(f.viewer, url + suffix, method, body)),
      f.request(f.admin, url, 'PATCH', {version: victim.version, share: {kind: 'private'}}),
      f.request(f.admin, url, 'DELETE'),
    ]);
    assert.ok(statuses.every(res => [200, 201, 204, 404].includes(res.status)), statuses.map(res => res.status).join(', '));
    for (const [suffix, method, body] of operations) {
      const hidden = await response(await f.request(f.viewer, url + suffix, method, body), 404);
      const absent = await response(await f.request(f.viewer, path + '/' + randomUUID() + suffix, method, body), 404);
      assert.deepEqual(hidden, absent);
    }
  }
});

test('gadget routes reject invalid references, identifiers, month and link settings', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('CONF');
  const dashboard = await response<Dashboard>(await f.request(f.member, path, 'POST', {
    name: 'Календарь сортировочного центра', widgets: [widget('calendar', {source}), widget('labels', {source})],
  }), 201);
  const url = path + '/' + dashboard.id;
  for (const options of [
    widget('spacer', {height: 10_000}),
    widget('bubble', {source, days: 30, sizeBy: 'comments'}),
    widget('averageAge', {source, days: 0, interval: 'day'}),
    widget('labels', {source: {kind: 'tql', q: 'project = = ('}}),
    ...['data:text/html,1', '/\\evil.example', '/%5C%5Cevil.example', '/\t/evil.example']
      .map(href => widget('quickLinks', {links: [{label: 'Маршрут', href}]})),
  ]) await response(await f.request(f.member, url, 'PATCH', {version: dashboard.version, widgets: [options]}), 400);
  const inaccessible = async (projectId: string) => response(await f.request(f.member, url, 'PATCH', {
    version: dashboard.version, widgets: [widget('roadMap', {projectId, days: 30})],
  }), 404);
  assert.deepEqual(await inaccessible(hidden.id), await inaccessible(randomUUID()));
  const calendar = url + '/widgets/' + dashboard.widgets[0]!.id;
  for (const month of ['2026-13', '0000-01', '2026-1', '2026-01&month=2026-02'])
    await response(await f.request(f.member, calendar + '?month=' + month), 400);
  await response(await f.request(f.member, calendar + '?month=9999-12'), 200);
  await response(await f.request(f.member, url + '/widgets/' + dashboard.widgets[1]!.id + '?month=2026-01'), 400);
  await response(await f.request(f.member, url + '/widgets/xx'), 400);
  await response(await f.request(f.member, url + '/favorite', 'PUT', {favorite: 'yes'}), 400);
  for (const share of [{kind: 'group', id: randomUUID()}, {kind: 'project', id: hidden.id}])
    await response(await f.request(f.member, url + '/copy', 'POST', {name: 'Недоступная копия', share}), 404);

  const label = 'ночь"смена\\север';
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверить бирки', labels: [label]}), 201);
  const labels = await response<DashboardWidgetData>(await f.request(f.member, url + '/widgets/' + dashboard.widgets[1]!.id), 200);
  const search = labels.rows.find(row => row.label === label)?.searchQuery;
  assert.equal(typeof search, 'string');
  const results = await response<{items: {key: string}[]}>(await f.request(f.member, '/query/search?' + new URLSearchParams({q: String(search)})), 200);
  assert.deepEqual(results.items.map(({key}) => key), [issue.key]);

});
