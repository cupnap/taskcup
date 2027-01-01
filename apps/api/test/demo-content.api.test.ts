import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {dashboardDataSchema, dashboardWidgetSchema, workflowApprovalRoundSchema, workflowSchemeSchema,
  supportedLocales, type AppLocale, type VelocityReport} from '@taskcup/shared';
import {createUnconfiguredTestServer} from './harness';
import {response} from './issues-fixture';

const writeHeaders = {'Content-Type': 'application/json', 'Origin': 'http://taskcup.test', 'x-taskcup-request': '1'};

async function demoContentServer(t: TestContext) {
  for (const [key,value] of [['TASKCUP_DEMO','1'],['TASKCUP_DEMO_PER_ADDRESS','20']] as const) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const server = await createUnconfiguredTestServer();
  t.after(server.close);
  return server;
}

async function enterDemo(base: string, language: AppLocale) {
  const entry = await fetch(base + '/demo', {method: 'POST', headers: writeHeaders, body: JSON.stringify({language})});
  assert.equal(entry.status, 200, await entry.clone().text());
  const cookie = entry.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const {path} = await entry.json() as {path: string};
  assert.match(path, /^\/boards\/[0-9a-f-]{36}$/u);
  return {path, cookie, boardId: path.slice('/boards/'.length)};
}

test('a Persian demo opens a populated sprint with backlog, approvals, history and a private dashboard', async t => {
  const {base, db} = await demoContentServer(t);
  const {path, cookie, boardId} = await enterDemo(base, 'fa');
  const get = (path: string) => fetch(base + path, {headers: {cookie}});
  const {rows: [board]} = await db.pool.query<{project_id: string; name: string; project: string}>(
    'SELECT b.project_id,b.name,p.name AS project FROM boards b JOIN projects p ON p.id=b.project_id WHERE b.id=$1', [boardId]);
  assert.equal(board?.name, 'ارسال سفارش');
  assert.equal(board.project, 'برنامهٔ موبایل');
  const projectId = board.project_id;

  const {rows: sprints} = await db.pool.query<{id: string; status: string; current: boolean; name: string}>(`SELECT id,status,name,
    current_date BETWEEN start_date AND end_date AS current FROM board_sprints WHERE board_id=$1 ORDER BY start_date`, [boardId]);
  assert.deepEqual(sprints.map(({status,current}) => [status,current]), [['completed',false],['completed',false],['active',true]]);
  const active = sprints.at(-1)!;
  assert.equal(active.name, 'اسپرینت ۱۴: تحویل آسان‌تر');

  const {rows: issues} = await db.pool.query<{
    title: string; labels: string[]; active: boolean; parent_id: string | null; due_date: string | null; assignee_id: string | null;
  }>(`SELECT title,labels,board_sprint_id=$2 AS active,parent_id,due_date,assignee_id
    FROM issues WHERE project_id=$1 ORDER BY number`, [projectId,active.id]);
  assert.equal(issues.filter(row => row.active).length, 9);
  assert.equal(issues.filter(row => row.parent_id).length, 2);
  assert.ok(issues.some(row => row.title === 'سفارش دوباره از سابقهٔ خرید' && !row.active));
  assert.ok(issues.some(row => row.title === 'پوستهٔ تیره برای صفحهٔ پرداخت' && row.labels.includes('طراحی') && row.due_date));
  assert.equal(new Set(issues.flatMap(row => row.assignee_id ? [row.assignee_id] : [])).size, 4);

  const {rows: [features]} = await db.pool.query(`SELECT
    (SELECT count(*)::int FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE i.project_id=$1) AS comments,
    (SELECT count(*)::int FROM issue_links l JOIN issues i ON i.id=l.source_id WHERE i.project_id=$1) AS links,
    (SELECT count(DISTINCT h.sprint_id)::int FROM board_sprint_history h JOIN board_sprints s ON s.id=h.sprint_id
      WHERE s.project_id=$1 AND h.done_at_exit AND h.exit_outcome='done_at_completion') AS historical_sprints,
    (SELECT count(*)::int FROM workflow_approval_rounds WHERE project_id=$1 AND state='pending') AS approvals`, [projectId]);
  assert.deepEqual(features, {comments: 3, links: 2, historical_sprints: 2, approvals: 2});

  const {rows: [scheme]} = await db.pool.query('SELECT live FROM workflow_schemes WHERE project_id=$1', [projectId]);
  const live = workflowSchemeSchema.parse(scheme!.live);
  assert.equal(live.statuses.length, 4);
  assert.ok(live.workflows[0]?.transitions.some(edge => edge.name === 'ارسال برای بازبینی'));
  const {rows: [dashboard]} = await db.pool.query<{id: string; share_kind: string; widgets: unknown}>(`
    SELECT d.id,d.share_kind,dashboard_read_widgets(d.widgets,d.widget_extensions) AS widgets FROM dashboard_defaults df
    JOIN dashboards d ON d.id=df.dashboard_id AND d.owner_id=df.user_id JOIN projects p ON p.lead_id=df.user_id
    WHERE p.id=$1`, [projectId]);
  assert.equal(dashboard?.share_kind, 'private');
  assert.deepEqual(dashboardWidgetSchema.array().parse(dashboard.widgets).map(widget => widget.kind),
    ['sprintHealth','assigned','distribution','sprintBurndown']);
  assert.deepEqual(await response(await get('/dashboards/default'), 200), {id: dashboard.id});
  const dashboardData = dashboardDataSchema.parse(await response(await get('/dashboards/' + dashboard.id + '/data'), 200));
  assert.equal(dashboardData.widgets.length, 4);
  assert.ok(dashboardData.widgets.every(widget => !widget.error && widget.rows.length));

  const velocity = await response<VelocityReport>(await get(path + '/reports?kind=velocity'), 200);
  assert.deepEqual(velocity.points.map(point => point.completed), [13,15]);

  const {rows: [approval]} = await db.pool.query<{id: string; key: string}>(`SELECT r.id,p.key || '-' || i.number AS key
    FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id JOIN projects p ON p.id=i.project_id
    WHERE r.project_id=$1 AND i.number=3`, [projectId]);
  assert.ok(approval);
  const vote = await fetch(base + '/issues/' + approval.key + '/approvals/' + approval.id + '/decision', {
    method: 'POST',
    headers: {...writeHeaders, cookie},
    body: JSON.stringify({decision: 'approve'}),
  });
  assert.equal(workflowApprovalRoundSchema.parse(await response(vote, 201)).state, 'approved');
});

test('all 15 demo languages provision a complete private project and localized visitor', async t => {
  const {base, db} = await demoContentServer(t);
  const projects: Record<AppLocale, string> = {
    en: 'Mobile app', es: 'Aplicación móvil', de: 'Mobile App', ja: 'モバイルアプリ', fr: 'Appli mobile',
    'pt-BR': 'App móvel', ru: 'Мобильное приложение', it: 'App mobile', nl: 'Mobiele app', pl: 'Aplikacja mobilna',
    tr: 'Mobil uygulama', id: 'Aplikasi seluler', 'zh-CN': '移动应用', fa: 'برنامهٔ موبایل', cs: 'Mobilní aplikace',
  };
  for (const language of supportedLocales) {
    const {boardId} = await enterDemo(base, language);
    const {rows: [installed]} = await db.pool.query(`SELECT p.name, u.language_preference AS language,
      (SELECT count(*)::int FROM issues i WHERE i.project_id=p.id) AS issues,
      (SELECT count(*)::int FROM demo_people d WHERE d.visit_id=u.id) AS people
      FROM boards b JOIN projects p ON p.id=b.project_id JOIN users u ON u.id=p.lead_id WHERE b.id=$1`, [boardId]);
    assert.deepEqual(installed, {name: projects[language], language, issues: 22, people: 4});
  }
});

test('demo retries project-key collisions and shows short recognizable issue keys', async t => {
  const {base, db} = await demoContentServer(t);
  const first = await enterDemo(base, 'en');
  await db.pool.query(`
    CREATE SEQUENCE demo_key_collision;
    CREATE FUNCTION demo_test_key_collision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('demo_key_collision')=1 THEN SELECT key INTO NEW.key FROM projects LIMIT 1; END IF;
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER demo_test_key_collision BEFORE INSERT ON projects
      FOR EACH ROW EXECUTE FUNCTION demo_test_key_collision()`);
  const second = await enterDemo(base, 'fa');
  assert.equal((await db.pool.query('SELECT last_value::int FROM demo_key_collision')).rows[0]?.last_value,2);
  const keys = await db.pool.query<{key:string}>(`
    SELECT p.key FROM projects p JOIN boards b ON b.project_id=p.id WHERE b.id=ANY($1::uuid[])`,
  [[first.boardId,second.boardId]]);
  assert.equal(new Set(keys.rows.map(({key}) => key)).size,2);
  for (const {key} of keys.rows) assert.match(key,/^MOB[23456789ACDEFGHJKMNPQRTUVWXY]{3}$/);
  const {rows:[visit]} = await db.pool.query<{key:string}>(`
    SELECT p.key FROM projects p JOIN boards b ON b.project_id=p.id WHERE b.id=$1`,[second.boardId]);
  assert.equal((await fetch(base+'/issues/'+visit!.key+'-1',{headers:{cookie:second.cookie}})).status,200);
});

test('demo showcase reads stay within one project and keep automation and settings locked', async t => {
  const {base, db} = await demoContentServer(t);
  const own = await enterDemo(base,'en');
  const other = await enterDemo(base,'ru');
  const project = async (board: string) => {
    const {rows:[row]} = await db.pool.query<{id:string}>('SELECT project_id AS id FROM boards WHERE id=$1',[board]);
    return row!.id;
  };
  const id = await project(own.boardId);
  const foreignId = await project(other.boardId);
  const release = async (projectId: string) => {
    const {rows:[row]} = await db.pool.query<{id:string}>(`
      INSERT INTO release_versions(project_id,name,position) VALUES($1,'Isolation fixture',99) RETURNING id`,[projectId]);
    return row!.id;
  };
  const version = await release(id);
  const foreignVersion = await release(foreignId);
  const get = (path: string, cookie = own.cookie) => fetch(base + path,{headers:{cookie}});
  const path = '/projects/' + id;
  const foreign = '/projects/' + foreignId;
  const range = new URLSearchParams({from: new Date().toISOString().slice(0,10),
    to: new Date(Date.now()+7*86400_000).toISOString().slice(0,10)});
  for (const suffix of ['/views/summary','/timeline?'+range,'/views/calendar?'+range,
    '/views/calendar/unscheduled','/components/options','/versions','/versions/options','/workflow/diagram','/automation/examples']) {
    await response(await get(path+suffix),200);
    await response(await get(foreign+suffix),404);
    await response(await get(path+suffix,other.cookie),404);
  }
  for (const day of ['/views/my-day', '/views/my-day/next']) await response(await get(day),200);
  for (const suffix of ['', '/issues', '/notes?format=text', '/approvers']) {
    await response(await get(path+'/versions/'+version+suffix),200);
    await response(await get(path+'/versions/'+foreignVersion+suffix),404);
    await response(await get(foreign+'/versions/'+foreignVersion+suffix),404);
  }
  for (const kind of ['burndown','velocity']) {
    const {rows:[sprint]} = await db.pool.query<{id:string}>(
      "SELECT id FROM board_sprints WHERE board_id=$1 AND status='active'",[own.boardId]);
    const query = kind==='velocity' ? '?kind=velocity' : '?kind=burndown&sprintId='+sprint!.id;
    await response(await get(own.path+'/reports'+query),200);
    await response(await get(own.path+'/reports'+query,other.cookie),404);
  }
  for (const suffix of ['/workflow','/automation/rules','/automation/usage','/timeline/settings'])
    await response(await get(path+suffix),403);
  const examples = await response<{id:string}[]>(await get(path+'/automation/examples'),200);
  assert.ok(examples.length >= 2);
  assert.equal((await db.pool.query('SELECT FROM automation_rules WHERE enabled')).rowCount,0);
  assert.equal((await db.pool.query('SELECT FROM automation_runs')).rowCount,0);
});

test('demo work has varied daytime timestamps and a history shared by different people', async t => {
  const {base, db} = await demoContentServer(t);
  const {path, cookie, boardId} = await enterDemo(base,'en');
  const {rows:[sprint]} = await db.pool.query<{id:string}>(
    "SELECT id FROM board_sprints WHERE board_id=$1 AND status='active'",[boardId]);
  const {rows: cards} = await db.pool.query<{id:string;created:Date;updated:Date;entered:Date}>(`
    SELECT id,created_at AS created,updated_at AS updated,coalesce(query_status_entered_at,created_at) AS entered
    FROM issues WHERE board_sprint_id=$1 ORDER BY number`,[sprint!.id]);
  assert.equal(cards.length,9);
  for (const field of ['created','updated','entered'] as const) {
    assert.ok(new Set(cards.map(row => row[field].toISOString().slice(0,10))).size >= 3,field);
    assert.ok(cards.every(row => row[field].getUTCHours() >= 8 && row[field].getUTCHours() < 19),field);
  }
  assert.ok(cards.every(({created,updated,entered}) => created < updated && created <= entered && entered <= updated &&
    updated.valueOf() < Date.now()));
  const board = await response<{items:{id:string;columnEnteredAt:string}[]}>(
    await fetch(base+path+'/cards?sprintId='+sprint!.id,{headers:{cookie}}),200);
  const inColumns = new Map(cards.map(({id,entered}) => [id,entered.toISOString()]));
  const scheduled = board.items.filter(card => inColumns.has(card.id));
  assert.equal(scheduled.length,9);
  for (const card of scheduled) assert.equal(card.columnEnteredAt,inColumns.get(card.id));
  const {rows: [authors]} = await db.pool.query(`SELECT
    (SELECT count(DISTINCT actor_id)::int FROM issue_history WHERE issue_id=ANY($1::uuid[])) AS history,
    (SELECT count(DISTINCT author_id)::int FROM issue_comments WHERE issue_id=ANY($1::uuid[])) AS comments`,
  [cards.map(({id}) => id)]);
  assert.ok(authors!.history >= 3);
  assert.equal(authors!.comments,3);
});
