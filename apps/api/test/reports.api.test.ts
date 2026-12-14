import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { Board, ControlReport, Issue } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const { rows: [board] } = await f.db.pool.query<{ id: string }>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const { rows: statuses } = await f.db.pool.query<{ id: string; category: string }>(
    'SELECT id,category FROM issue_statuses WHERE project_id=$1', [f.main.id],
  );
  const status = new Map(statuses.map(row => [row.category, row.id]));
  const at = (day: number) => `2025-02-${String(day).padStart(2,'0')}T12:00:00.000Z`;
  const url = '/boards/' + board!.id + '/reports';
  async function sprint(name: string, first: number | null, last: number | null) {
    const { rows: [row] } = await f.db.pool.query<{id: string}>(
      `INSERT INTO board_sprints(board_id,project_id,name,status,started_at,completed_at,start_date,end_date,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,'2025-02-01','2025-02-05','2025-01-01') RETURNING id`,
      [board!.id, f.main.id, name, last ? 'completed' : first ? 'active' : 'planned', first && at(first), last && at(last)],
    );
    return row!.id;
  }
  async function issue(title: string, current: string, hidden = false) {
    const item = await response<Issue>(await f.request(f.admin, f.list, 'POST', { title }), 201);
    await f.db.pool.query('UPDATE issues SET created_at=$2,status_id=$3 WHERE id=$1', [item.id, at(1), status.get(current)]);
    if (hidden) {
      await f.db.pool.query(
        `WITH level AS (INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,$3,ARRAY['role:admin']) RETURNING id)
          UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, item.id, 'Отдел качества ' + item.key],
      );
    }
    return item;
  }
  async function history(issue: Issue, field: string, before: unknown, after: unknown, day: number) {
    await f.db.pool.query(
      'INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [issue.id,f.admin.id,field,JSON.stringify(before),JSON.stringify(after),at(day)],
    );
  }
  async function membership(sprintId: string, issue: Issue, from: number, to: number, points: number, endPoints: number,
    outcome: string, done = false, subtask = false) {
    await f.db.pool.query(
      `INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,left_at,start_points,end_points,exit_outcome,done_at_exit,subtask)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [sprintId,issue.id,at(from),at(to),points,endPoints,outcome,done,subtask],
    );
    if (subtask) await f.db.pool.query('UPDATE board_sprint_history SET subtask=true WHERE sprint_id=$1 AND issue_id=$2', [sprintId, issue.id]);
  }
  return { ...f, at, status, url, sprint, issue, history, membership, boardId: board!.id };
}

test('burndown replays estimate, completion, reopening and membership changes; sprint report keeps exit outcomes', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Отгрузка в горные районы', 1, 5);
  const route = await f.issue('Согласовать рейс на Смолян', 'todo');
  const parcel = await f.issue('Отправить партию возвратов', 'done');
  const gate = await f.issue('Закрыть северные ворота', 'todo');
  await f.membership(sprint, route, 1, 5, 5, 8, 'carried_over');
  await f.membership(sprint, parcel, 2, 5, 3, 3, 'done_at_completion', true);
  await f.membership(sprint, gate, 1, 4, 2, 2, 'removed');
  await f.history(route,'storyPoints',5,8,2);
  await f.history(route,'statusId',f.status.get('todo'),f.status.get('done'),3);
  await f.history(route,'statusId',f.status.get('done'),f.status.get('todo'),4);
  await f.history(parcel,'statusId',f.status.get('todo'),f.status.get('done'),3);
  const points = await response<{points: {at: string; remaining: number; ideal: number}[]}>(
    await f.request(f.viewer, f.url + '?kind=burndown&sprintId=' + sprint + '&unit=points'), 200,
  );
  const byTime = new Map(points.points.map(point => [point.at, point.remaining]));
  // Start 5+2; then 8+3+2. Both resolve, then the first reopens as the gate leaves.
  assert.deepEqual([1,2,3,4,5].map(day => byTime.get(f.at(day))), [7, 13, 2, 8, 8]);
  assert.equal(points.points[0]?.ideal, 7);
  assert.equal(points.points.at(-1)?.ideal, 0);
  const report = await response<{done: (Issue & {added: boolean})[]; incomplete: Issue[]; removed: (Issue & {outcome: string})[]}>(
    await f.request(f.viewer, f.url + '?kind=sprint&sprintId=' + sprint), 200,
  );
  assert.deepEqual(report.done.map(i=>i.id),[parcel.id]);
  assert.deepEqual(report.incomplete.map(i=>i.id),[route.id]);
  assert.deepEqual(report.done.filter(i=>i.added).map(i=>i.id),[parcel.id]);
  assert.deepEqual(report.removed.map(i=>[i.id,i.outcome]),[[gate.id,'removed']]);
});

test('velocity skips planned and active sprints, excludes subtask points, and respects issue visibility', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Северный маршрут', 1, 5);
  await f.sprint('Южный маршрут', 6, null);
  await f.sprint('Восточный маршрут', null, null);
  const route = await f.issue('Подготовить северный маршрут', 'done');
  const subtask = await f.issue('Проверить шинный комплект', 'done');
  const hidden = await f.issue('Согласовать особый допуск', 'done', true);
  await f.membership(sprint, route, 1, 5, 5, 8, 'done_at_completion', true);
  await f.membership(sprint, subtask, 1, 5, 13, 13, 'done_at_completion', true, true);
  await f.membership(sprint, hidden, 1, 5, 3, 3, 'done_at_completion', true);
  const url = f.url + '?kind=velocity';
  for (const [actor, committed, completed] of [[f.viewer, 5, 8], [f.admin, 8, 11]] as const) {
    const result = await response<{points: {sprintId: string; committed: number; completed: number}[]}>(await f.request(actor, url), 200);
    assert.deepEqual(result.points.map(p=>[p.sprintId,p.committed,p.completed]), [[sprint, committed, completed]]);
  }
  await response(await f.request(f.outsider, url), 404);
  await response(await f.request(f.viewer, '/boards/мусор/reports?kind=velocity'), 400);
  await response(await f.request(f.viewer, f.url + '?kind=burndown&sprintId=' + randomUUID()), 404);
  await response(await f.request(f.viewer, f.url + '?kind=flow&from=мусор&to=2025-02-05'), 400);
  await response(await f.request(f.viewer, url + '&unrecognized=true'), 400);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='report.view'",
  );
  await response(await f.request(f.viewer, '/boards/' + f.boardId), 200);
  await response(await f.request(f.viewer, url), 403);
  await response(await f.request(f.member, url), 200);
});

test('cumulative flow follows board column transitions and control chart measures time spent in progress', async t => {
  const f = await fixture(t);
  const issue = await f.issue('Доставить посылку к открытию пункта', 'done');
  const hidden = await f.issue('Перепроверить накладную служебной доставки', 'done', true);
  await f.history(issue,'statusId',f.status.get('todo'),f.status.get('in_progress'),2);
  await f.history(issue,'statusId',f.status.get('in_progress'),f.status.get('done'),4);
  await f.history(hidden,'statusId',f.status.get('todo'),f.status.get('in_progress'),2);
  await f.history(hidden,'statusId',f.status.get('in_progress'),f.status.get('done'),5);
  const range = '&from=2025-02-01&to=2025-02-05';
  const flow = await response<{points: {day: string; counts: number[]}[]}>(await f.request(f.viewer, f.url + '?kind=flow' + range), 200);
  assert.deepEqual(flow.points.map(row=>row.counts),[[1,0,0],[0,1,0],[0,1,0],[0,0,1],[0,0,1]]);
  const control = await response<ControlReport>(await f.request(f.viewer, f.url + '?kind=control' + range), 200);
  assert.deepEqual(control.points.map(row=>[row.id,row.days,row.average]),[[issue.id,2,2]]);
  assert.deepEqual([control.total,control.average,control.median,control.deviation],[1,2,2,0]);
  const adminControl = await response<ControlReport>(
    await f.request(f.admin,f.url+'?kind=control'+range),200);
  assert.deepEqual(adminControl.points.map(row=>[row.id,row.days,row.average]),[[issue.id,2,2.5],[hidden.id,3,2.5]]);
  assert.deepEqual([adminControl.total,adminControl.average,adminControl.median,adminControl.deviation],[2,2.5,2.5,0.5]);
});

test('cumulative flow applies a published board mapping only after the column moves', async t => {
  const f = await fixture(t);
  await f.issue('Принять возвраты водителя утренней смены','todo');
  const boardUrl = '/boards/' + f.boardId;
  const board = await response<Board>(await f.request(f.admin,boardUrl),200);
  const [waiting,working] = board.columns;
  const updated = board.columns.map(({id,name,wipLimit,backlog,statusIds}) => ({
    id,name,wipLimit,backlog,
    statusIds:id===waiting!.id ? [] : id===working!.id ? [...statusIds,...waiting!.statusIds] : statusIds,
  }));
  await response(await f.request(f.admin,boardUrl,'PATCH',{
    name:board.name,version:board.version,swimlanes:board.swimlanes,columns:updated,
  }),200);
  // Use a fixed earlier observation window while exercising the normal board update.
  await f.db.pool.query("UPDATE report_board_revisions SET at=$2 WHERE board_id=$1 AND at>'-infinity'",[board.id,f.at(3)]);
  const result = await response<{points: {counts:number[]}[]}>(
    await f.request(f.viewer,f.url+'?kind=flow&from=2025-02-01&to=2025-02-05'),200);
  assert.deepEqual(result.points.map(({counts}) => counts),[[1,0,0],[1,0,0],[0,1,0],[0,1,0],[0,1,0]]);
});

test('active burndown draws the ideal line to the planned end without forecasting actual work', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Выдача заказов после инвентаризации',1,null);
  const item = await f.issue('Провести перекличку дежурной смены','todo');
  await f.db.pool.query(
    "UPDATE board_sprints SET started_at=now()-interval '2 days',end_date=current_date+5 WHERE id=$1", [sprint]);
  await f.db.pool.query(
    `INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points)
      VALUES ($1,$2,now()-interval '3 days',8)`, [sprint,item.id]);
  const result = await response<{points:{remaining:number|null;ideal:number}[]}>(
    await f.request(f.viewer,f.url+'?kind=burndown&sprintId='+sprint),200);
  assert.equal(result.points[0]?.remaining,null);
  assert.equal(result.points[0]?.ideal,8);
  assert.equal(result.points[1]?.remaining,8);
  assert.equal(result.points.at(-2)?.remaining,8);
  assert.equal(result.points.at(-1)?.remaining,null);
  assert.equal(result.points.at(-1)?.ideal,0);
});

test('sprint replay preserves completion after a later reopening and filters exits by issue access', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Выдача зимних заказов', 1, 5);
  const reopened = await f.issue('Повторно проверить пломбы после выдачи', 'todo');
  const deleted = await f.issue('Отменённый выезд на склад', 'todo');
  const moved = await f.issue('Перенести контроль перевозчика', 'todo');
  const hidden = await f.issue('Накладная внутреннего контроля', 'todo', true);
  await f.membership(sprint, reopened, 1, 5, 5, 5, 'done_at_completion', true);
  await f.membership(sprint, deleted, 1, 4, 2, 2, 'deleted');
  await f.membership(sprint, moved, 1, 3, 3, 3, 'moved_project');
  await f.membership(sprint, hidden, 1, 5, 13, 13, 'carried_over');
  await f.history(reopened,'statusId',f.status.get('done'),f.status.get('todo'),6);
  await f.db.pool.query('UPDATE issues SET deleted_at=$2 WHERE id=$1',[deleted.id,f.at(4)]);
  const target = await f.project('VEND');
  await f.db.pool.query(
    `UPDATE issues SET project_id=$2,
      type_id=(SELECT id FROM issue_types WHERE project_id=$2 AND is_default),
      status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND is_default)
      WHERE id=$1`, [moved.id,target.id],
  );
  const points = await response<{points: {at: string; remaining: number}[]}>(
    await f.request(f.viewer, f.url + '?kind=burndown&sprintId=' + sprint + '&unit=issues'), 200,
  );
  assert.deepEqual(points.points.map(({at,remaining}) => [at,remaining]), [
    ['2025-02-01T00:00:00.000Z',null], [f.at(1),1], [f.at(4),0], [f.at(5),0], ['2025-02-05T23:59:59.999Z',null],
  ]);
  const url = f.url + '?kind=sprint&sprintId=' + sprint;
  type Details = {done: Issue[]; incomplete: Issue[]; removed: (Issue & {outcome: string})[]};
  const viewer = await response<Details>(await f.request(f.viewer,url),200);
  assert.deepEqual(viewer.done.map(({id}) => id),[reopened.id]);
  assert.deepEqual(viewer.incomplete,[]);
  assert.deepEqual(viewer.removed.map(({id,outcome}) => [id,outcome]),[[deleted.id,'deleted']]);
  const admin = await response<Details>(await f.request(f.admin,url),200);
  assert.deepEqual(admin.incomplete.map(({id}) => id),[hidden.id]);
  assert.deepEqual(new Map(admin.removed.map(({id,outcome}) => [id,outcome])),
    new Map([[deleted.id,'deleted'],[moved.id,'moved_project']]));

  // An issue-only author grant has the same effect on its current card and on sprint history.
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'author') WHERE action='issue.view'");
  await f.db.pool.query('UPDATE issues SET author_id=$2 WHERE id=$1',[moved.id,f.member.id]);
  const newKey = target.key + moved.key.slice(moved.key.lastIndexOf('-'));
  await response(await f.request(f.member,'/projects/'+target.id),404);
  const current = await response<Issue>(await f.request(f.member,'/issues/'+newKey),200);
  const author = await response<Details>(await f.request(f.member,url),200);
  const movedExit = author.removed.find(({id}) => id===moved.id);
  assert.deepEqual([movedExit?.key,movedExit?.title,movedExit?.outcome],[current.key,current.title,'moved_project']);
});

test('early sprint completion ends observations while the guide reaches the planned local date; burndown ignores subtasks', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Досрочная передача зимней смене', 1, 3);
  const main = await f.issue('Сдать маршрутный лист', 'todo');
  const child = await f.issue('Подписать приложение к маршрутному листу', 'todo');
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.viewer.id]);
  await f.membership(sprint, main, 1, 3, 8, 8, 'carried_over');
  await f.membership(sprint, child, 1, 3, 5, 5, 'carried_over', false, true);
  for (const [unit, starting] of [['points', 8], ['issues', 1]] as const) {
    const { points } = await response<{points: {at:string; remaining:number | null; ideal:number}[]}>(
      await f.request(f.viewer,f.url+'?kind=burndown&sprintId='+sprint+'&unit='+unit),200);
    assert.deepEqual(points[0], {at:'2025-01-31T22:00:00.000Z', remaining:null, ideal:starting});
    assert.equal(points[1]?.remaining, starting);
    assert.equal(points[1]?.at, f.at(1));
    assert.equal(points[2]?.remaining, starting);
    assert.equal(points[2]?.at, f.at(3));
    const guideStart = Date.parse('2025-01-31T22:00:00.000Z');
    const guideEnd = Date.parse('2025-02-05T21:59:59.999Z');
    const fraction = (guideEnd - Date.parse(f.at(3))) / (guideEnd - guideStart);
    assert.ok(Math.abs(points[2]!.ideal - starting * fraction) < 1e-9);
    assert.deepEqual(points[3], {at:new Date(guideEnd).toISOString(), remaining:null, ideal:0});
  }
});

test('sprint report counts estimates once, snapshots changes and marks scope additions on their only row', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Сдача ночного маршрута', 1, 5);
  const route = await f.issue('Проверить журнал ночных выездов', 'done');
  const map = await f.issue('Приложить карту к журналу', 'todo');
  const slip = await f.issue('Распечатать обновлённый талон', 'done');
  await f.membership(sprint, route, 1, 5, 3, 8, 'done_at_completion', true);
  await f.membership(sprint, map, 1, 5, 5, 13, 'carried_over', false, true);
  await f.membership(sprint, slip, 2, 3, 2, 3, 'removed');
  await f.membership(sprint, slip, 4, 5, 3, 5, 'done_at_completion', true);
  type Row = { id: string; points: number | null; initialPoints: number | null; added: boolean };
  const report = await response<{done:Row[]; incomplete:Row[]; removed:Row[]; totals:Record<string,number>}>(
    await f.request(f.viewer, f.url+'?kind=sprint&sprintId='+sprint), 200);
  const rows = [...report.done, ...report.incomplete, ...report.removed];
  assert.equal(rows.length, 3);
  assert.deepEqual(report.done.map(({id, initialPoints, points, added}) => [id, initialPoints, points, added]),
    [[route.id, 3, 8, false], [slip.id, 2, 5, true]]);
  assert.deepEqual(report.incomplete.map(({id, initialPoints, points}) => [id, initialPoints, points]), [[map.id,null,null]]);
  assert.deepEqual(report.totals, {committed:3, completed:13, incomplete:0, removed:0});
});

test('control chart skips direct completions and centers a window with standard deviation', async t => {
  const f = await fixture(t);
  const template = await f.issue('Сверить маршрут по путевому листу', 'done');
  const {rows: seeded} = await f.db.pool.query<{id:string; number:number}>(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,created_at,resolved_at)
    SELECT i.project_id,100+n,i.type_id,i.status_id,i.priority_id,i.title || ' №' || n,i.author_id,
      '2025-01-01T12:00Z','2025-02-02T00:00Z'::timestamptz + n * interval '1 hour'
    FROM issues i CROSS JOIN generate_series(1,55) n WHERE i.id=$1 RETURNING id,number`, [template.id]);
  await f.db.pool.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT i.id,i.author_id,'statusId',to_jsonb(v.old_id),to_jsonb(v.new_id),v.at
    FROM issues i CROSS JOIN LATERAL (VALUES
      ($2::uuid,$3::uuid,i.resolved_at - (i.number-100) * interval '1 hour'),
      ($3::uuid,i.status_id,i.resolved_at)
    ) v(old_id,new_id,at) WHERE i.number>=101 AND i.project_id=$1`,
  [f.main.id,f.status.get('todo'),f.status.get('in_progress')]);
  // A shortcut from To Do straight to Done must never enter the sample.
  await f.history(template,'statusId',f.status.get('todo'),f.status.get('done'),2);
  const {points} = await response<{points:{id:string; days:number; average:number; deviation:number}[]}>(
    await f.request(f.viewer,f.url+'?kind=control&from=2025-02-01&to=2025-02-06'),200);
  assert.equal(points.length, 55);
  const first = points[0]!;
  assert.equal(first.id, seeded.find(row => row.number === 101)?.id);
  // Eleven points at the center, six at the left edge. Durations are 1,2,…,55 hours.
  assert.ok(Math.abs(first.average - 3.5 / 24) < 1e-9);
  assert.ok(Math.abs(first.deviation - Math.sqrt(35 / 12) / 24) < 1e-9);
  assert.ok(Math.abs(points[27]!.average - 28 / 24) < 1e-9);
  assert.ok(Math.abs(points[27]!.deviation - Math.sqrt(10) / 24) < 1e-9);
});

test('control chart samples the full 90 days and computes statistics across all 5000 cycles', async t => {
  const f = await fixture(t);
  const template = await f.issue('Сверить акт приёмки в региональном распределительном центре', 'done');
  const total = 5000;
  const dayMs = 86_400_000;
  const start = Date.parse('2025-01-01T00:00:00Z');
  const cycles = Array.from({length:total}, (_, index) => {
    const n = index + 1;
    const hours = 5 + n * 13 % 43 + (n > 4000 ? 48 : 0);
    const at = start + Math.floor((index < 4000 ? index * 88 / 4000 : 88 + (index - 4000) / 500) * dayMs);
    return {n, days:hours / 24, at:new Date(at).toISOString(), working:new Date(at - hours * 3_600_000).toISOString()};
  });
  await f.db.pool.query(`
    WITH seeded AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS s(n int,at timestamptz,working timestamptz)
    ), inserted AS (
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,created_at,resolved_at)
      SELECT i.project_id,s.n+100,i.type_id,i.status_id,i.priority_id,i.title || ' · партия ' || s.n,
        i.author_id,s.working-interval '2 days',s.at
      FROM issues i CROSS JOIN seeded s WHERE i.id=$1
      RETURNING id,number,author_id,status_id,resolved_at
    )
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT i.id,i.author_id,'statusId',to_jsonb(v.before),to_jsonb(v.after),v.at
    FROM inserted i JOIN seeded s ON i.number=s.n+100
    CROSS JOIN LATERAL (VALUES
      ($3::uuid,$4::uuid,s.working),
      ($4::uuid,i.status_id,i.resolved_at)
    ) v(before,after,at)`, [template.id,JSON.stringify(cycles),f.status.get('todo'),f.status.get('in_progress')]);

  const query = '?kind=control&from=2025-01-01&to=2025-03-31';
  await rejected(await f.request(f.viewer,'/boards/'+randomUUID()+'/reports'+query),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,f.url+'?kind=control&from=мусор&to=2025-03-31'),400,'INVALID_INPUT');
  const report = await response<ControlReport>(await f.request(f.viewer, f.url+query),200);
  assert.equal(report.points.length,1000);
  assert.equal(report.points[0]?.at,cycles[0]?.at,'the earliest completion stays visible');
  assert.equal(report.points.at(-1)?.at,cycles.at(-1)?.at,'the latest completion stays visible');
  const coveredDays = report.points.map(point=>point.at.slice(0,10));
  assert.equal(new Set(coveredDays).size,90);
  assert.ok(coveredDays.filter(day=>day>='2025-03-30').length<30,'the last two days keep their time-proportional share');

  const mean = (values: number[]) => values.reduce((sum,value)=>sum+value,0)/values.length;
  const deviation = (values: number[], average: number) => Math.sqrt(mean(values.map(value=>(value-average)**2)));
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual-expected)<1e-9, `${actual} ≈ ${expected}`);
  const days = cycles.map(cycle=>cycle.days);
  const sorted = [...days].sort((a,b)=>a-b);
  const average = mean(days);
  assert.equal(report.total,total);
  assert.equal(report.truncated,true);
  near(report.average!,average);
  near(report.median!,(sorted[2499]!+sorted[2500]!)/2);
  near(report.deviation!,deviation(days,average));
  const byTime = new Map(cycles.map((cycle,index)=>[cycle.at,index]));
  for (const point of report.points) {
    const index = byTime.get(point.at)!;
    near(point.days,days[index]!);
    const window = days.slice(Math.max(0,index-500),index+501);
    const average = mean(window);
    near(point.average,average);
    near(point.deviation,deviation(window,average));
  }
});

test('control and flow wait for the same per-actor TQL admission slots', async t => {
  const f = await fixture(t);
  const client = await f.db.pool.connect();
  const previous = process.env.QUERY_WAIT_TIMEOUT_MS;
  process.env.QUERY_WAIT_TIMEOUT_MS = '100';
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('taskcup:tql:'||n||':'||$1::text,0))
      FROM generate_series(1,4) n`,[f.viewer.id]);
    for (const kind of ['control','flow']) {
      const reply = await f.request(f.viewer,f.url+'?kind='+kind+'&from=2025-02-01&to=2025-02-03');
      assert.equal(reply.status,429,kind+' holds a TQL slot');
      assert.equal(reply.headers.get('Retry-After'),'1');
    }
  } finally {
    if (previous === undefined) delete process.env.QUERY_WAIT_TIMEOUT_MS;
    else process.env.QUERY_WAIT_TIMEOUT_MS = previous;
    await client.query('ROLLBACK');
    client.release();
  }
  for (const kind of ['control','flow'])
    await response(await f.request(f.viewer,f.url+'?kind='+kind+'&from=2025-02-01&to=2025-02-03'),200);
});

test('a late sprint keeps the guide endpoint at the planned date and actual work afterwards', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Отложенная сверка маршрутов',1,8);
  const item = await f.issue('Дождаться сверки накладной от перевозчика','todo');
  await f.membership(sprint,item,1,8,3,3,'carried_over');
  const {points} = await response<{points:{at:string; ideal:number|null; remaining:number|null}[]}>(
    await f.request(f.viewer,f.url+'?kind=burndown&sprintId='+sprint),200);
  assert.deepEqual(points.find(point=>point.at==='2025-02-05T23:59:59.999Z'),
    {at:'2025-02-05T23:59:59.999Z',remaining:3,ideal:0});
  assert.deepEqual(points.at(-1),{at:f.at(8),remaining:3,ideal:null});
});

test('control chart replays workflow category changes as well as issue status changes', async t => {
  const f = await fixture(t);
  const item = await f.issue('Подтвердить завершение автоматической сверки','in_progress');
  await f.db.pool.query(`
    INSERT INTO report_status_categories(project_id,status_id,at,category)
    VALUES ($1,$2,$3,'done'),($1,$2,$4,'in_progress'),($1,$2,$5,'done')`,
  [f.main.id,f.status.get('in_progress'),f.at(3),f.at(4),f.at(5)]);
  for (const [end,completed,days] of [[3,3,2],[4,null,0],[5,5,3]] as const) {
    const {points,...summary} = await response<ControlReport>(
      await f.request(f.viewer,f.url+'?kind=control&from=2025-02-01&to=2025-02-0'+end),200);
    assert.deepEqual(points.map(({id,at,days})=>[id,at,days]),completed ? [[item.id,f.at(completed),days]] : []);
    assert.deepEqual(summary,{kind:'control',total:completed ? 1 : 0,average:completed ? days : null,
      median:completed ? days : null,deviation:completed ? 0 : null,truncated:false});
  }
});

test('burnup separates scope changes from completions, reopening and restricted issues', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Приём заявок на обслуживание', 1, 5);
  const route = await f.issue('Обновить график дежурств', 'done');
  const secret = await f.issue('Закрыть срочный допуск', 'todo', true);
  await f.membership(sprint, route, 1, 5, 3, 8, 'done_at_completion', true);
  await f.membership(sprint, secret, 1, 5, 13, 13, 'carried_over');
  await f.history(route, 'storyPoints', 3, 8, 2);
  await f.history(route, 'statusId', f.status.get('todo'), f.status.get('done'), 3);
  await f.history(route, 'statusId', f.status.get('done'), f.status.get('todo'), 4);
  await f.history(route, 'statusId', f.status.get('todo'), f.status.get('done'), 5);
  const url = f.url + '?kind=burnup&sprintId=' + sprint;
  type Point = {at: string; scope: number; completed: number};
  type Burnup = {points: Point[]; guideline: {at: string; completed: number}[]};
  const viewer = await response<Burnup>(await f.request(f.viewer, url), 200);
  assert.deepEqual(viewer.points.map(p => [p.at, p.scope, p.completed]),
    [1,2,3,4,5].map((day, i) => [f.at(day), day === 1 ? 3 : 8, [0,0,8,0,8][i]]));
  assert.deepEqual(viewer.guideline, [
    {at: '2025-02-01T00:00:00.000Z', completed: 0},
    {at: '2025-02-05T23:59:59.999Z', completed: 3},
  ], 'The burnup guideline spans the scheduled sprint and uses its visible starting scope');
  const admin = await response<Burnup>(await f.request(f.admin, url), 200);
  assert.equal(admin.points.at(-1)?.scope, 21);
  assert.equal(admin.guideline.at(-1)?.completed, 16);
  const counted = await response<Burnup>(await f.request(f.viewer, url + '&unit=issues'), 200);
  assert.equal(counted.guideline.at(-1)?.completed, 1);
  await response(await f.request(f.outsider, url), 404);
  await response(await f.request(f.viewer, f.url + '?kind=burnup&sprintId=мусор'), 400);
  await response(await f.request(f.viewer, f.url + '?kind=burnup&sprintId=' + randomUUID()), 404);
});

test('calendar reports count only visible issues, preserve empty days and measure age at each boundary', async t => {
  const f = await fixture(t);
  const item = await f.issue('Согласовать доставку к открытию', 'done');
  const hidden = await f.issue('Распределить закрытые заявки', 'todo', true);
  const open = await f.issue('Перенести приём на понедельник', 'todo');
  await f.db.pool.query('UPDATE issues SET resolved_at=$2,updated_at=$2 WHERE id=$1', [item.id, f.at(3)]);
  await f.db.pool.query('UPDATE issues SET created_at=$2,updated_at=$2 WHERE id=$1', [open.id, f.at(2)]);
  await f.db.pool.query('UPDATE issues SET updated_at=$2 WHERE id=$1', [hidden.id, f.at(2)]);
  const range = '&from=2025-02-01&to=2025-02-04';
  type Point = {day: string; created: number; resolved: number; count: number; averageDays: number | null};
  const expectations = {
    createdResolved: ['created', [1,1,0,0]],
    recentlyCreated: ['resolved', [1,0,0,0]],
    resolutionTime: ['averageDays', [null,null,2,null]],
    averageAge: ['averageDays', [0.5,1,1.5,2.5]],
    timeSince: ['count', [0,1,1,0]],
  } as const;
  for (const [kind, [key, expected]] of Object.entries(expectations)) {
    await t.test(kind, async () => {
      const url = f.url + '?kind=' + kind + range + (kind === 'timeSince' ? '&dateField=updated' : '');
      const result = await response<{points: Point[]}>(await f.request(f.viewer, url), 200);
      assert.deepEqual(result.points.map(point => point.day), ['2025-02-01','2025-02-02','2025-02-03','2025-02-04']);
      assert.deepEqual(result.points.map(point => point[key]), expected);
      await response(await f.request(f.outsider, url), 404);
      await response(await f.request(f.viewer, url.replace('2025-02-01','мусор')), 400);
    });
  }
});

test('report filters intersect version, visible epic and board quick filters before grouping', async t => {
  const f = await fixture(t);
  const epic = await f.issue('Обновление регионального терминала', 'todo');
  const hiddenEpic = await f.issue('Закрытый договор на терминал', 'todo', true);
  await f.db.pool.query(`
    UPDATE issues SET type_id=(SELECT id FROM issue_types WHERE project_id=$1 AND epic)
    WHERE id=ANY($2::uuid[])`, [f.main.id, [epic.id, hiddenEpic.id]]);
  const inScope = await f.issue('Закрыть заявку поставщика', 'done');
  const excluded = await f.issue('Сверить накладные', 'todo');
  const hidden = await f.issue('Секретный заказ склада', 'done', true);
  const other = await f.issue('Провести независимую проверку', 'done');
  await f.db.pool.query(`
    UPDATE issues SET parent_id=$1,labels=ARRAY['терминал'],
      resolved_at=CASE WHEN id=$2 THEN NULL ELSE $3::timestamptz END
    WHERE id=ANY($4::uuid[])`, [epic.id, excluded.id, f.at(3), [inScope.id, excluded.id, hidden.id]]);
  await f.db.pool.query("UPDATE issues SET labels=ARRAY['архив'] WHERE id=$1", [excluded.id]);
  const {rows: [version]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO release_versions(project_id,name,position) VALUES($1,'Терминал 2.1',1) RETURNING id`, [f.main.id]);
  await f.db.pool.query(`
    INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
    SELECT $1,unnest($2::uuid[]),'fixVersions',$3`, [f.main.id, [inScope.id, excluded.id, hidden.id, other.id], version!.id]);
  const quick = randomUUID();
  await f.db.pool.query('UPDATE boards SET quick_filters=$2 WHERE id=$1', [f.boardId,
    JSON.stringify([{id: quick, name: 'Заявки терминала', q: 'labels = "терминал"'}])]);
  const filters = '&epicId=' + epic.id + '&versionId=' + version!.id + '&quickFilterId=' + quick;
  const url = f.url + '?kind=groupBy&field=labels';
  type Group = {groups: {value: string; total: number; completed: number; issues: {id: string; key: string; title: string}[]}[]};
  const result = await response<Group>(await f.request(f.viewer, url + filters), 200);
  assert.deepEqual(result.groups, [{value: 'терминал', total: 1, completed: 1,
    issues: [{id: inScope.id, key: inScope.key, title: inScope.title}]}]);
  const admin = await response<Group>(await f.request(f.admin, url + filters), 200);
  assert.deepEqual(admin.groups.map(({value,total,completed}) => [value,total,completed]), [['терминал',2,2]]);
  assert.deepEqual(new Set(admin.groups[0]!.issues.map(({id}) => id)), new Set([inScope.id, hidden.id]));
  const drilldown = f.url + '/group-issues?field=labels&value=' + encodeURIComponent('терминал') + filters;
  type GroupPage = {items: {id: string}[]; nextCursor: string | null};
  const visibleRows = await response<GroupPage>(await f.request(f.viewer, drilldown + '&limit=1'),200);
  assert.deepEqual(visibleRows.items.map(({id}) => id), [inScope.id]);
  assert.equal(visibleRows.nextCursor,null);
  const first = await response<GroupPage>(await f.request(f.admin, drilldown + '&limit=1'),200);
  assert.deepEqual(first.items.map(({id}) => id),[inScope.id]);
  assert.ok(first.nextCursor);
  const cursor = '&cursor=' + encodeURIComponent(first.nextCursor);
  const next = await response<GroupPage>(await f.request(f.admin, drilldown + '&limit=1' + cursor),200);
  assert.deepEqual(next.items.map(({id}) => id),[hidden.id]);
  await response(await f.request(f.admin, f.url + '/group-issues?field=labels' + filters + cursor),400);
  await response(await f.request(f.outsider, drilldown),404);
  const hiddenResponse = await response(await f.request(f.viewer, url + '&epicId=' + hiddenEpic.id), 404);
  assert.deepEqual(await response(await f.request(f.viewer, url + '&epicId=' + randomUUID()), 404), hiddenResponse);
  await response(await f.request(f.viewer, url + '&versionId=' + randomUUID()), 404);
  await response(await f.request(f.viewer, url + '&quickFilterId=' + randomUUID()), 404);
  await response(await f.request(f.viewer, url + '&quickFilterId=мусор'), 400);
  await response(await f.request(f.outsider, url + filters), 404);
});

test('calendar reports preserve local midnight, cumulative periods, and resolved-then-reopened age', async t => {
  const f = await fixture(t);
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.viewer.id]);
  const item = await f.issue('Согласовать время подачи машины', 'todo');
  await f.db.pool.query(`
    UPDATE issues SET created_at='2025-01-31T22:00:00Z',due_date='2025-02-02' WHERE id=$1`, [item.id]);
  await f.history(item, 'resolvedAt', null, f.at(2), 2);
  await f.history(item, 'resolvedAt', f.at(2), null, 3);
  const range = '&from=2025-02-01&to=2025-02-04';
  type Point = {day: string; created: number; resolved: number; count: number; averageDays: number | null};
  const age = await response<{points: Point[]}>(await f.request(f.viewer, f.url + '?kind=averageAge' + range), 200);
  assert.deepEqual(age.points.map(point => point.averageDays), [1,null,3,4]);
  const count = await response<{points: Point[]}>(
    await f.request(f.viewer, f.url + '?kind=timeSince&dateField=due' + range), 200);
  assert.deepEqual(count.points.map(point => point.count), [0,1,0,0]);
  const created = await response<{points: Point[]}>(
    await f.request(f.viewer, f.url + '?kind=createdResolved&interval=week&cumulative=true' + range), 200);
  assert.deepEqual(created.points.map(point => [point.day,point.created,point.resolved]), [
    ['2025-02-01',1,0], ['2025-02-03',1,0],
  ]);
});

test('created versus resolved shows the historical open trend and released versions on request', async t => {
  const f = await fixture(t);
  const reopened = await f.issue('Уточнить схему комплектации', 'todo');
  const late = await f.issue('Согласовать резервные маршруты', 'todo');
  await f.issue('Проверить закрытые условия поставки', 'todo', true);
  await f.history(reopened, 'resolvedAt', f.at(2), null, 3);
  await f.db.pool.query('UPDATE issues SET created_at=$2 WHERE id=$1', [late.id,f.at(3)]);
  await f.db.pool.query(`
    INSERT INTO release_versions(project_id,name,position,release_date,released) VALUES
      ($1,'3.1',1,'2025-02-02',true),($1,'3.1.4',2,'2025-02-03',true),($1,'4.0',3,'2025-02-04',false)`,
    [f.main.id],
  );
  const path = f.url + '?kind=createdResolved&from=2025-02-02&to=2025-02-04';
  type Trend = {
    points: {unresolved?: number}[];
    releaseMarkers?: {name: string; day: string}[];
  };
  const major = await response<Trend>(await f.request(f.viewer,path+'&unresolved=true&versions=major'),200);
  assert.deepEqual(major.points.map(point => point.unresolved),[0,2,2]);
  assert.deepEqual(major.releaseMarkers?.map(({name,day}) => [name,day]),[['3.1','2025-02-02']]);
  const all = await response<Trend>(await f.request(f.viewer,path+'&versions=all'),200);
  assert.deepEqual(all.releaseMarkers?.map(({name,day}) => [name,day]),[
    ['3.1','2025-02-02'],['3.1.4','2025-02-03'],
  ]);
  assert.ok(all.points.every(point => point.unresolved === undefined));
  await rejected(await f.request(f.viewer,path+'&versions=неизвестно'),400,'INVALID_INPUT');
});

test('time since reads visible date and datetime fields and honors a saved TQL filter', async t => {
  const f = await fixture(t);
  const first = await f.issue('Зарегистрировать приёмку партии', 'todo');
  const second = await f.issue('Проверить пломбы грузовика', 'todo');
  const privateIssue = await f.issue('Приёмка служебной поставки', 'todo', true);
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.viewer.id]);
  await f.db.pool.query("UPDATE issues SET labels=ARRAY['приёмка'] WHERE id=ANY($1::uuid[])", [[first.id, privateIssue.id]]);
  const {rows: fields} = await f.db.pool.query<{id: string; kind: string}>(`
    INSERT INTO customfield_definitions(name,kind,owner_project_id)
    VALUES ('День приёмки','date',$1),('Время регистрации','datetime',$1) RETURNING id,kind`, [f.main.id]);
  for (const field of fields) {
    await f.db.pool.query(`
      INSERT INTO customfield_values(issue_id,field_id,value,date_value,time_value)
      SELECT id,$2,to_jsonb('2025-02-03'::text),CASE WHEN $3='date' THEN '2025-02-03'::date END,
        CASE WHEN $3='datetime' THEN '2025-02-02T22:15:00Z'::timestamptz END
      FROM unnest($1::uuid[]) id`, [[first.id, second.id, privateIssue.id], field.id, field.kind]);
  }
  const {rows: [filter]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO query_saved_filters(owner_id,name,q,share_kind) VALUES($1,'Приёмка по накладным','labels = "приёмка"','private') RETURNING id`, [f.viewer.id]);
  for (const {id} of fields) {
    const path = f.url + '?kind=timeSince&from=2025-02-02&to=2025-02-03&dateField=cf[' + id + ']&filterId=' + filter!.id;
    const report = await response<{points: {count: number}[]}>(await f.request(f.viewer, path), 200);
    assert.deepEqual(report.points.map(p => p.count), [0, 1]);
    await response(await f.request(f.member, path), 404);
  }
});

test('read-scoped tokens can request the new report models described by OpenAPI', async t => {
  const f = await fixture(t);
  const {secret} = await response<{secret: string}>(await f.request(f.viewer,'/profile/tokens','POST',{
    name:'Сводка за неделю',scopes:['read'],
  }),201);
  const get = (path: string) => fetch(f.base + path,{headers:{authorization:'Bearer ' + secret}});
  await response(await get(f.url + '?kind=groupBy&field=labels'),200);
  await response(await get(f.url + '/group-issues?field=labels'),200);
  await response(await get(f.url + '?kind=createdResolved&from=2025-02-01&to=2025-02-05'),200);
  const outsider = await response<{secret: string}>(await f.request(f.outsider,'/profile/tokens','POST',{
    name:'Чужая сводка',scopes:['read'],
  }),201);
  await response(await fetch(f.base + f.url + '?kind=groupBy&field=labels',{
    headers:{authorization:'Bearer ' + outsider.secret},
  }),404);
  type Operation = {'x-token-scopes': string[]; responses: {'200': unknown}};
  const {paths} = await response<{paths: Record<string,{get: Operation}>}>(await get('/openapi.json'),200);
  const reports = paths['/boards/{boardId}/reports']?.get;
  const groupIssues = paths['/boards/{boardId}/reports/group-issues']?.get;
  assert.ok(reports?.['x-token-scopes'].includes('read'));
  assert.ok(groupIssues?.['x-token-scopes'].includes('read'));
  for (const kind of ['burnup','averageAge','epicReport','versionReport','groupBy'])
    assert.ok(JSON.stringify(reports?.responses[200]).includes(kind));
  assert.ok(JSON.stringify(groupIssues?.responses[200]).includes('nextCursor'));
});


test('project-wide grouping stops using complete coverage when an issue becomes restricted', async t => {
  const f = await fixture(t);
  const visible = await f.issue('Выдать комплект сканеров', 'todo');
  const restricted = await f.issue('Сверить договор на оборудование', 'todo');
  const url = f.url + '?kind=groupBy&field=labels';
  type Groups = {groups: {total: number; issues: {id: string}[]}[]};
  const group = async () => (await response<Groups>(await f.request(f.viewer,url),200)).groups[0];
  assert.equal((await group())?.total,2);
  await f.db.pool.query(`
    WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
      VALUES ($1,'Закрытый договор',ARRAY['role:admin']) RETURNING id)
    UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`,[f.main.id,restricted.id]);
  assert.deepEqual((await group())?.issues.map(({id})=>id),[visible.id]);
  assert.equal((await group())?.total,1);
});

async function savePresentation(f: Awaited<ReturnType<typeof fixture>>, presentation: object) {
  const path = '/boards/' + f.boardId;
  const {name, version, swimlanes, columns} = await response<Board>(await f.request(f.admin, path), 200);
  return response<Board>(await f.request(f.admin, path, 'PATCH', {name, version, swimlanes, columns, presentation}), 200);
}

test('sprint estimates use commitment and exit history for original time, issue count and visible numeric fields', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Доставка лабораторных образцов', 1, 5);
  const sample = await f.issue('Получить контейнер из лаборатории', 'done');
  const added = await f.issue('Проверить журнал температуры', 'todo');
  const hidden = await f.issue('Передать служебный пакет', 'done', true);
  await f.membership(sprint, sample, 1, 5, 7, 8, 'done_at_completion', true);
  await f.membership(sprint, added, 2, 5, 3, 3, 'carried_over');
  await f.membership(sprint, hidden, 1, 5, 11, 11, 'done_at_completion', true);
  await f.history(sample, 'originalEstimate', 1800, 5400, 3);
  await f.history(sample, 'originalEstimate', 5400, 9000, 6);
  await f.db.pool.query('INSERT INTO worklog_estimates(issue_id,original_seconds) VALUES($1,9000),($2,7200),($3,3600)',
    [sample.id, hidden.id, added.id]);
  await savePresentation(f, {estimation: {mode: 'originalEstimate'}});
  type Estimates = {totals: {committed: number; completed: number; incomplete: number}};
  const url = f.url + '?kind=sprint&sprintId=' + sprint;
  const sprintReport = await response<Estimates>(await f.request(f.viewer, url), 200);
  assert.deepEqual(sprintReport.totals, {committed: 1800, completed: 5400, incomplete: 3600, removed: 0});
  const cardPage = await response<{items: {id: string; estimate?: number | null}[]}>(await f.request(f.viewer,
    '/boards/' + f.boardId + '/cards?view=backlog'), 200);
  assert.equal(cardPage.items.find(({id}) => id === added.id)?.estimate, 3600);
  const overview = await response<{backlog: {sprintId: string | null; estimate?: number}[]}>(
    await f.request(f.viewer, '/boards/' + f.boardId + '/overview'), 200);
  assert.equal(overview.backlog.find(entry => entry.sprintId === null)?.estimate, 3600);
  const velocity = await response<{points: {committed: number; completed: number}[]}>(
    await f.request(f.viewer, f.url + '?kind=velocity'), 200);
  assert.deepEqual(velocity.points.map(({committed, completed}) => [committed, completed]), [[1800, 5400]]);
  await rejected(await f.request(f.outsider, url), 404, 'NOT_FOUND');

  await savePresentation(f, {estimation: {mode: 'issueCount'}});
  assert.deepEqual((await response<Estimates>(await f.request(f.viewer, url), 200)).totals,
    {committed: 1, completed: 1, incomplete: 1, removed: 0});

  const field = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST',
    {name: 'Объём охлаждения', kind: 'number'}), 201);
  await f.db.pool.query('INSERT INTO customfield_values(issue_id,field_id,value,number_value) VALUES ($1,$2,to_jsonb(21),21)',
    [sample.id, field.id]);
  const snapshot = (value: number) => JSON.stringify([{id: field.id, name: 'Объём охлаждения', kind: 'number', value}]);
  await f.history(sample, 'customFields.' + field.id, snapshot(4.5), snapshot(12), 3);
  await f.history(sample, 'customFields.' + field.id, snapshot(12), snapshot(21), 6);
  await savePresentation(f, {estimation: {mode: 'number', fieldId: field.id}});
  assert.deepEqual((await response<Estimates>(await f.request(f.viewer, url), 200)).totals,
    {committed: 4.5, completed: 12, incomplete: 0, removed: 0});
});

test('working-day reports apply the board timezone, holidays and standard workweek', async t => {
  const f = await fixture(t);
  const sprint = await f.sprint('Приёмка контрольной партии', 1, 5);
  const sample = await f.issue('Проверить контрольную партию', 'done');
  await f.membership(sprint, sample, 1, 5, 8, 8, 'done_at_completion', true);
  await f.history(sample, 'statusId', f.status.get('todo'), f.status.get('in_progress'), 2);
  await f.history(sample, 'statusId', f.status.get('in_progress'), f.status.get('done'), 5);
  const calendar = {timeZone: 'Europe/Athens', weekdays: [1, 2, 3, 4, 5], holidays: ['2025-02-04']};
  const configured = await savePresentation(f, {calendar});
  const {name, version, columns, swimlanes} = configured;
  const path = '/boards/' + f.boardId;
  await rejected(await f.request(f.viewer, path, 'PATCH', {name, version, columns, swimlanes, presentation: {calendar}}),
    403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path, 'PATCH', {name, version, columns, swimlanes,
    presentation: {calendar: {...calendar, holidays: ['0000-01-01']}}}), 400, 'INVALID_INPUT');
  const range = '&from=2025-02-01&to=2025-02-05';
  const flow = await response<{points: {day: string; counts: number[]}[]}>(await f.request(f.viewer, f.url + '?kind=flow' + range), 200);
  assert.deepEqual(flow.points.map(point => [point.day, point.counts]), [
    ['2025-02-03', [0, 1, 0]], ['2025-02-05', [0, 0, 1]],
  ]);
  const control = await response<ControlReport>(await f.request(f.viewer, f.url + '?kind=control' + range), 200);
  assert.ok(Math.abs(control.points[0]!.days - (1 + 14 / 24)) < 0.00001);
  const chart = await response<{points: {at: string; ideal: number | null}[]}>(await f.request(f.viewer,
    f.url + '?kind=burndown&sprintId=' + sprint), 200);
  const ideal = new Map(chart.points.map(({at, ideal}) => [at, ideal]));
  assert.equal(ideal.get('2025-01-31T22:00:00.000Z'), 8);
  assert.equal(ideal.get('2025-02-02T22:00:00.000Z'), 8);
  assert.equal(ideal.get('2025-02-03T22:00:00.000Z'), ideal.get('2025-02-04T22:00:00.000Z'));
  assert.ok(ideal.has('2025-02-03T22:00:00.000Z'));
  assert.equal(chart.points.at(-1)?.ideal, 0);
});

test('control chart keeps elapsed work monotonic across the repeated local hour', async t => {
  const f = await fixture(t);
  const issue = await f.issue('Проверить журнал ночной смены', 'done');
  await f.history(issue, 'statusId', f.status.get('todo'), f.status.get('in_progress'), 2);
  await f.history(issue, 'statusId', f.status.get('in_progress'), f.status.get('done'), 3);
  await f.db.pool.query(`UPDATE issue_history
    SET created_at=CASE WHEN created_at=$2::timestamptz THEN '2025-11-02 05:40:00+00'::timestamptz
      ELSE '2025-11-02 06:15:00+00'::timestamptz END
    WHERE issue_id=$1 AND field='statusId'`, [issue.id, f.at(2)]);
  await savePresentation(f, {calendar: {timeZone: 'America/New_York', weekdays: [7], holidays: []}});
  const report = await response<ControlReport>(await f.request(f.viewer,
    f.url + '?kind=control&from=2025-11-02&to=2025-11-02'), 200);
  assert.equal(report.total, 1);
  assert.ok(Math.abs(report.points[0]!.days - 35 / (25 * 60)) < 0.00001);
});
