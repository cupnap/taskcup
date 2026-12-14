import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { systemDashboardId, type Dashboard, type Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

const path = '/dashboards';
const name = 'Диспетчерская · отдел межскладской логистики';
const query = { kind: 'tql', q: 'project = SHIP' };
const widgets = [
  { id: randomUUID(), kind: 'results', column: 0, source: query, fields: ['key', 'title', 'assignee'] },
  { id: randomUUID(), kind: 'distribution', column: 1, source: query, field: 'status', chart: 'bar' },
  { id: randomUUID(), kind: 'createdResolved', column: 0, source: query, days: 365, interval: 'day' },
  { id: randomUUID(), kind: 'matrix', column: 1, source: query, first: 'priority', second: 'labels' },
  { id: randomUUID(), kind: 'assigned', column: 0, source: query },
  { id: randomUUID(), kind: 'activity', column: 1, source: query },
] as const;

test('dashboard sharing, ownership, layout and a personal default use current access', async t => {
  const f = await issueFixture(t);
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', { name, columns: 2, widgets }), 201);
  const url = path + '/' + dashboard.id;
  await response(await f.request(f.member, url), 404);
  await response(await f.request(f.member, url + '/data'), 404);
  const group = (await f.db.pool.query<{ id: string }>(
    "INSERT INTO permission_groups(name) VALUES ('Диспетчерская смена') RETURNING id",
  )).rows[0]!;
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)', [group.id, f.admin.id, f.member.id]);
  await response(await f.request(f.admin, url, 'PATCH', { version: dashboard.version, share: { kind: 'group', id: group.id } }), 200);
  await response(await f.request(f.member, url + '/data'), 200);
  await response(await f.request(f.viewer, url), 404);
  await response(await f.request(f.outsider, url), 404);
  const renamed = name + ' · смена 2';
  const edited = await response<Dashboard>(
    await f.request(f.admin, url, 'PATCH', { version: dashboard.version + 1, name: renamed, columns: 3, widgets: [...widgets].reverse(), share: { kind: 'project', id: f.main.id } }), 200);
  assert.equal(edited.name, renamed);
  assert.equal(edited.columns, 3);
  assert.deepEqual(edited.widgets, [...widgets].reverse());
  await response(await f.request(f.viewer, url + '/data'), 200);
  await response(await f.request(f.admin, url, 'PATCH', { name: 'Устаревшая версия', version: 1 }), 409);
  const page = await response<{items: {id: string}[]; nextCursor: string}>(await f.request(f.viewer, path + '?limit=1'), 200);
  const next = await response<{items: {id: string}[]}>(await f.request(f.viewer, path + '?limit=1&cursor=' + encodeURIComponent(page.nextCursor)), 200);
  assert.deepEqual([...page.items, ...next.items].map(item => item.id).sort(), [dashboard.id, systemDashboardId].sort());
  await response(await f.request(f.outsider, url), 404);
  await response(await f.request(f.member, url, 'PATCH', { version: edited.version, name: 'Перехват' }), 403);
  await response(await f.request(f.viewer, path + '/default', 'PUT', { id: dashboard.id }), 200);
  assert.deepEqual(await response(await f.request(f.viewer, path + '/default'), 200), { id: dashboard.id });
  assert.deepEqual(await response(await f.request(f.admin, path + '/default'), 200), { id: null });
  await response(await f.request(f.admin, url, 'PATCH', { version: edited.version, share: { kind: 'private' } }), 200);
  assert.deepEqual(await response(await f.request(f.viewer, path + '/default'), 200), { id: null });
});

test('all six dashboard widgets use issue visibility and the actor’s calendar at midnight', async t => {
  const f = await issueFixture(t);
  const { rows: [today] } = await f.db.pool.query<{ day: string }>(
    "SELECT to_char((date_trunc('week',now() AT TIME ZONE 'Europe/Athens'))::date - 1, 'YYYY-MM-DD') AS day",
  );
  const day = today!.day;
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.member.id]);
  const visible = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить вес контейнеров на ночной смене', labels: ['ночная смена'], assigneeId: f.member.id,
  }), 201);
  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Секретная накладная', labels: ['конфиденциально'], assigneeId: f.member.id,
  }), 201);
  await f.db.pool.query(
    `WITH level AS (INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,'Только диспетчер',ARRAY['role:admin']) RETURNING id)
      UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, hidden.id],
  );
  await f.db.pool.query(
    `UPDATE issues SET created_at=(($1::date + time '23:59') AT TIME ZONE 'Europe/Athens'),
      resolved_at=((($1::date+1) + time '00:01') AT TIME ZONE 'Europe/Athens') WHERE id=ANY($2::uuid[])`,
    [day, [visible.id, hidden.id]],
  );
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', { name, columns: 2, widgets, share: { kind: 'all' } }), 201);
  const url = path + '/' + dashboard.id + '/data';
  type WidgetData = { id: string; rows: Record<string, unknown>[]; error?: {code: string} };
  const results = (await response<{ widgets: WidgetData[] }>(await f.request(f.member, url), 200)).widgets;
  const [table, distribution, timeline, matrix, assigned, activity] = results;
  assert.deepEqual(results.map(result => result.id), widgets.map(widget => widget.id));
  assert.deepEqual(table?.rows.map(row => row.key), [visible.key]);
  assert.deepEqual(distribution?.rows.map(row => row.count), [1]);
  // 23:59 belongs to the first local day, 00:01 to the next one.
  assert.deepEqual(timeline?.rows.filter(row => row.created || row.resolved).map(row => [row.day, row.created, row.resolved]),
    [[day, 1, 0], [new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10), 0, 1]]);
  assert.deepEqual(matrix?.rows.map(row => [row.second, row.count]), [['ночная смена', 1]]);
  assert.deepEqual(assigned?.rows.map(row => row.key), [visible.key]);
  assert.deepEqual(activity?.rows.map(row => row.key), [visible.key]);
  const admin = (await response<{ widgets: WidgetData[] }>(await f.request(f.admin, url), 200)).widgets;
  assert.deepEqual(admin[1]?.rows.map(row => row.count), [2]);
  assert.equal(admin[0]?.rows.length, 2);
  const outsider = (await response<{ widgets: WidgetData[] }>(await f.request(f.outsider, url), 200)).widgets;
  assert.equal(outsider[0]?.rows.length, 0);
  assert.equal(outsider[1]?.rows.length, 0);
  const daysToMonday = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const priorMonday = new Date(Date.parse(day) - 6 * 86_400_000).toISOString().slice(0, 10);
  const weekly = { ...widgets[2], interval: 'week' };
  await response(await f.request(f.admin, path + '/' + dashboard.id, 'PATCH', { version: dashboard.version, widgets: [weekly] }), 200);
  const summary = await response<WidgetData>(await f.request(f.member, url.replace('/data', '/widgets/' + weekly.id)), 200);
  // Sunday night is in last week's bucket. Monday morning starts the next bucket.
  assert.deepEqual(summary.rows.filter(row => row.created || row.resolved).map(row => [row.day, row.created, row.resolved]),
    [[priorMonday, 1, 0], [daysToMonday, 0, 1]]);
});

test('dashboard routes reject malformed input, missing resources and foreign private filters', async t => {
  const f = await issueFixture(t);
  const filter = await response<{ id: string }>(await f.request(f.admin, '/query/filters', 'POST', { name, q: query.q }), 201);
  const withFilter = { ...widgets[0], source: { kind: 'filter', id: filter.id } };
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', { name, widgets: [withFilter], share: { kind: 'all' } }), 201);
  const url = path + '/' + dashboard.id;
  await response(await f.request(f.member, url + '/widgets/' + withFilter.id), 404);
  await response(await f.request(f.admin, url + '/widgets/' + withFilter.id), 200);
  const all = await response<{ widgets: { error: { code: string; status: number } }[] }>(await f.request(f.member, url + '/data'), 200);
  assert.equal(all.widgets[0]?.error.code, 'NOT_FOUND');
  assert.equal(all.widgets[0]?.error.status, 404);
  for (const [target, method, body, status] of [
    [path + '/мусор', 'GET', undefined, 400],
    [path + '/' + randomUUID(), 'GET', undefined, 404],
    [path + '?cursor=мусор', 'GET', undefined, 400],
    [url + '/widgets/' + randomUUID(), 'GET', undefined, 404],
    [url + '/widgets/мусор', 'GET', undefined, 400],
    [url + '/data?other=true', 'GET', undefined, 400],
    [path, 'POST', { name: 'Я'.repeat(121) }, 400],
    [path, 'POST', { name, columns: 1, widgets: [widgets[1]] }, 400],
    [path, 'POST', { name, widgets: [{ ...widgets[0], source: { kind: 'tql', q: 'status =' } }] }, 400],
    [path, 'POST', { name, widgets: [withFilter] }, 404],
    [path, 'POST', { name, share: { kind: 'project', id: randomUUID() } }, 404],
    [path, 'POST', { name, share: { kind: 'group', id: randomUUID() } }, 404],
    [path + '/default', 'PUT', { id: randomUUID() }, 404],
  ] as const) await response(await f.request(f.member, target, method, body), status);

  // An existing source can become private after the dashboard was saved.
  const filterUrl = '/query/filters/' + filter.id;
  await response(await f.request(f.admin, filterUrl, 'PATCH', { share: { kind: 'all' } }), 200);
  const borrowed = await response<Dashboard>(await f.request(f.member, path, 'POST', {
    name: 'Сводка второй смены', columns: 2, widgets: [withFilter],
  }), 201);
  await response(await f.request(f.admin, filterUrl, 'PATCH', { share: { kind: 'private' } }), 200);
  const borrowedUrl = path + '/' + borrowed.id;
  const moved = await response<{ widgets: { column: number }[] }>(await f.request(f.member, borrowedUrl, 'PATCH', {
    version: borrowed.version, widgets: [{ ...withFilter, column: 1 }],
  }), 200);
  assert.equal(moved.widgets[0]?.column, 1);
  await response(await f.request(f.member, borrowedUrl + '/widgets/' + withFilter.id), 404);
});

test('dashboard grouping combines equal displayed statuses across projects without losing counts', async t => {
  const f = await issueFixture(t);
  const other = await f.project('MOB');
  await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Доставить накладные в сортировочный центр', labels: ['доставка'],
  }), 201);
  await response<Issue>(await f.request(f.admin, '/projects/' + other.id + '/issues', 'POST', {
    title: 'Показать срок доставки в мобильном приложении', labels: ['доставка'],
  }), 201);

  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Рабочий поток двух команд', columns: 2, widgets: [
      { ...widgets[1], source: { kind: 'tql', q: '' } },
      { ...widgets[3], source: { kind: 'tql', q: '' }, first: 'status', second: 'labels' },
    ],
  }), 201);
  const data = await response<{ widgets: { rows: unknown[] }[] }>(await f.request(f.admin, path + '/' + dashboard.id + '/data'), 200);
  assert.deepEqual(data.widgets.map(widget => widget.rows), [
    [{ label: 'К выполнению', count: 2, color: '#64748b' }],
    [{ first: 'К выполнению', second: 'доставка', count: 2 }],
  ]);
});

test('widget table limits and totals honor the source and hide restricted rows', async t => {
  const f = await issueFixture(t);
  const item = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Пересчитать паллеты, ожидающие возврата', assigneeId:f.member.id,
  }),201);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id)
    SELECT project_id,n,type_id,status_id,priority_id,title||' №'||n,author_id,assignee_id
    FROM issues CROSS JOIN generate_series(2,53) n WHERE id=$1`,[item.id]);
  const {rows:[hidden]} = await f.db.pool.query<{id:string}>(`
    WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
      VALUES ($1,'Начальник склада',ARRAY['role:admin']) RETURNING id)
    UPDATE issues SET security_level_id=level.id FROM level WHERE project_id=$1 AND number=53 RETURNING issues.id`,[f.main.id]);
  assert.ok(hidden);
  const limits = [10,20,50];
  const views = limits.map((pageSize,index) => ({
    ...widgets[index === 1 ? 4 : 0], id:randomUUID(), pageSize,
  }));
  const {id} = await response<{id:string}>(await f.request(f.admin,path,'POST',{
    name, widgets:views, share:{kind:'all'},
  }),201);
  const {widgets:results} = await response<{widgets:{id:string;total:number;rows:{key:string}[]}[]}>(
    await f.request(f.member,path+'/'+id+'/data'),200);
  assert.deepEqual(results.map(({total,rows})=>[rows.length,total]),limits.map(limit=>[limit,52]));
  assert.ok(results.every(({rows})=>rows.every(row=>row.key!=='SHIP-53')));
  await response(await f.request(f.admin,path+'/'+id,'PATCH',{widgets:[{...views[0],pageSize:11}]}),400);
});

test('widget scope tracks an empty project and handles grouped and negated TQL without unrelated projects', async t => {
  const f = await issueFixture(t);
  const reserve = await f.project('RESERVE');
  const unrelated = await f.project('OTHER');
  const expression = 'NOT (project = OTHER OR project = RESERVE) AND summary ~ "накладная"';
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Накладные дежурной смены', q:expression,
  }),201);
  const views = [
    {...widgets[0],source:{kind:'filter',id:filter.id}},
    {...widgets[4],source:{kind:'tql',q:'project IN ("RESERVE","SHIP") OR project = RESERVE'}},
    {...widgets[5],source:{kind:'tql',q:'summary ~ "передача" OR project = RESERVE'}},
  ];
  const {id} = await response<{id:string}>(await f.request(f.admin,path,'POST',{name,columns:2,widgets:views}),201);
  type Data = {projectIds:string[]; widgets:{projectIds:string[]; rows:unknown[]}[]};
  const dashboardUrl = path+'/'+id;
  const data = await response<Data>(await f.request(f.admin,dashboardUrl+'/data'),200);
  assert.deepEqual(data.widgets.map(row=>[row.projectIds?.sort(),row.rows]),[
    [[f.main.id],[]],[[reserve.id,f.main.id].sort(),[]],
    [[reserve.id,f.main.id,unrelated.id].sort(),[]],
  ]);
  const widget = await response<Data['widgets'][number]>(await f.request(f.admin,dashboardUrl+'/widgets/'+views[1]!.id),200);
  assert.deepEqual(widget.projectIds.sort(),[reserve.id,f.main.id].sort());
});

test('distribution uses published workflow colors and matrix axes follow status and priority order', async t => {
  const f = await issueFixture(t);
  const options = await response<{statuses:{id:string; name:string}[]; priorities:{id:string; name:string}[]}>(
    await f.request(f.admin,f.options),200);
  const [first,second] = options.statuses;
  const [highest,high] = options.priorities;
  await f.db.pool.query('UPDATE issue_statuses SET color=$2 WHERE id=$1',[first!.id,'#a3438f']);
  const counts = [[first!.id,highest!.id,1],[second!.id,high!.id,3]] as const;
  for (const [status,priority,count] of counts) {
    for (let i=0;i<count;i++) {
      const item = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать перевозку возврата '+i}),201);
      await f.db.pool.query('UPDATE issues SET status_id=$2,priority_id=$3 WHERE id=$1',[item.id,status,priority]);
    }
  }
  const {id} = await response<{id:string}>(await f.request(f.admin,path,'POST',{
    name, columns:2, widgets:[widgets[1],{...widgets[3],first:'status',second:'priority'}],
  }),201);
  const {widgets:[chart,matrix]} = await response<{widgets:{
    rows:{label:string;color:string}[]; axes?:{first:string[];second:string[]};
  }[]}>(await f.request(f.admin,path+'/'+id+'/data'),200);
  assert.equal(chart!.rows.find(row=>row.label===first!.name)?.color,'#a3438f');
  assert.deepEqual(matrix!.axes,{first:[first!.name,second!.name],second:[highest!.name,high!.name]});
});

test('created and resolved series preserve daily counts and accumulate across empty buckets', async t => {
  const f = await issueFixture(t);
  const item = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Уточнить график приёмки'}),201);
  await f.db.pool.query(`UPDATE issues SET created_at=current_date-3,resolved_at=current_date-1 WHERE id=$1`,[item.id]);
  const widget = {...widgets[2],days:4};
  const {id} = await response<{id:string}>(await f.request(f.admin,path,'POST',{name,widgets:[widget]}),201);
  const {rows} = await response<{rows:Record<string,number>[]}>(
    await f.request(f.admin,path+'/'+id+'/widgets/'+widget.id),200);
  assert.deepEqual(rows.map(({created,resolved,createdTotal,resolvedTotal})=>[created,resolved,createdTotal,resolvedTotal]),
    [[1,0,1,0],[0,0,1,0],[0,1,1,1],[0,0,1,1]]);
});
