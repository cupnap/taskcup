import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Dashboard, DashboardData, DashboardWidgetData, Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

type F = Awaited<ReturnType<typeof issueFixture>>;

async function scenario(f: F) {
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const {rows: [status]} = await f.db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='in_progress' ORDER BY position LIMIT 1", [f.main.id]);
  const {rows: [sprint]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO board_sprints(board_id,project_id,name,status,started_at,start_date,end_date)
      VALUES ($1,$2,'Ночные рейсы','active',now()-interval '2 days',current_date-2,current_date+5) RETURNING id`, [board!.id, f.main.id]);
  const {rows: [version]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO release_versions(project_id,name,start_date,release_date,position)
      VALUES ($1,'Зимний релиз',current_date-5,current_date+3,1) RETURNING id`, [f.main.id]);
  return {boardId: board!.id, statusId: status!.id, sprintId: sprint!.id, versionId: version!.id};
}

async function decorate(f: F, issue: Issue, projectId: string, ctx: Awaited<ReturnType<typeof scenario>>, inSprint: boolean, resolved: boolean) {
  await f.db.pool.query(
    `UPDATE issues SET status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND category=$3 ORDER BY position LIMIT 1),
      due_date=current_date, created_at=now()-interval '3 days', worklog_original=7200, worklog_remaining=3600,
      resolved_at=CASE WHEN $3='done' THEN now()-interval '1 day' END, assignee_id=$4, story_points=8 WHERE id=$1`,
    [issue.id, projectId, resolved ? 'done' : 'in_progress', f.viewer.id]);
  for (const table of ['issue_votes', 'issue_watchers'])
    await f.db.pool.query(`INSERT INTO ${table}(issue_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [issue.id, f.viewer.id]);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at) VALUES ($1,$2,'Ответ диспетчера',now()-interval '2 days')`,
    [issue.id, f.member.id]);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    VALUES ($1,$2,'statusId',to_jsonb($3::uuid),to_jsonb($4::uuid),now()-interval '2 days')`,
  [issue.id, f.admin.id, ctx.statusId, issue.statusId]);
  await f.db.pool.query(`INSERT INTO worklog_entries(issue_id,author_id,project_id,seconds,started_at) VALUES ($1,$2,$3,1800,now())`,
    [issue.id, f.admin.id, projectId]);
  if (inSprint) {
    await f.db.pool.query(`INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points) VALUES ($1,$2,now()-interval '3 days',8)`,
      [ctx.sprintId, issue.id]);
    await f.db.pool.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id) VALUES ($1,$2,'fixVersions',$3)`,
      [projectId, issue.id, ctx.versionId]);
  }
}

test('hidden issues and projects leave shared gadget rows and counts unchanged', async t => {
  const f = await issueFixture(t);
  const ctx = await scenario(f);
  const other = await f.project('CONF');
  const source = {kind: 'tql', q: 'labels in ("склад", "секрет")'};
  const period = {days: 30, interval: 'day'};
  const kinds: ({kind: string} & Record<string, unknown>)[] = [
    {kind: 'averageAge', ...period, source}, {kind: 'averageTimeInStatus', ...period, statusId: ctx.statusId, source},
    {kind: 'averageTimesInStatus', ...period, statusId: ctx.statusId, source}, {kind: 'bubble', days: 30, sizeBy: 'participants', source},
    {kind: 'bubble', days: 30, sizeBy: 'votes', source},
    {kind: 'recentlyCreated', ...period, source}, {kind: 'resolutionTime', ...period, source},
    {kind: 'timeSince', ...period, dateField: 'due', source}, {kind: 'timeSince', ...period, dateField: 'created', source},
    {kind: 'timeToFirstResponse', ...period, source}, {kind: 'calendar', source}, {kind: 'inProgress', source},
    {kind: 'labels', source}, {kind: 'voted', source}, {kind: 'watched', source}, {kind: 'heatMap', field: 'labels', source},
    {kind: 'heatMap', field: 'assignee', source},
    {kind: 'workloadPie', field: 'assignee', measure: 'original', source}, {kind: 'workloadPie', field: 'status', measure: 'remaining', source},
    {kind: 'workloadPie', field: 'assignee', measure: 'spent', source},
    {kind: 'daysRemaining', boardId: ctx.boardId}, {kind: 'sprintHealth', boardId: ctx.boardId},
    {kind: 'sprintBurndown', boardId: ctx.boardId}, {kind: 'sprintBurndown', boardId: ctx.boardId, unit: 'points'},
    {kind: 'agileWallboard', boardId: ctx.boardId},
    {kind: 'versionReport', projectId: f.main.id, versionId: ctx.versionId}, {kind: 'roadMap', projectId: f.main.id, days: 30},
    {kind: 'projects'}, {kind: 'favoriteFilters'},
  ];
  const widgets = kinds.map(w => ({...w, id: randomUUID(), column: 0}));
  const visible = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Видимая накладная', labels: ['склад']}), 201);
  await decorate(f, visible, f.main.id, ctx, true, false);
  const visibleDone = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Закрытая видимая накладная', labels: ['склад']}), 201);
  await decorate(f, visibleDone, f.main.id, ctx, true, true);
  const dashboards: Dashboard[] = [];
  for (let i = 0; i < widgets.length; i += 20) {
    dashboards.push(await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
      name: 'Общая сводка ' + i, share: {kind: 'all'}, widgets: widgets.slice(i, i + 20),
    }), 201));
  }
  async function snapshot() {
    const data = new Map<string, DashboardWidgetData>();
    for (const dashboard of dashboards) {
      const url = '/dashboards/' + dashboard.id;
      const packet = await response<DashboardData>(await f.request(f.viewer, url + '/data'), 200);
      for (const item of packet.widgets) data.set(item.id, item);
      for (const widget of dashboard.widgets) {
        const item = await response<DashboardWidgetData>(await f.request(f.viewer, url + '/widgets/' + widget.id), 200);
        data.set(widget.id + '/single', item);
      }
    }
    return data;
  }
  const before = await snapshot();
  for (const widget of widgets) assert.equal(before.get(widget.id)?.error, undefined);
  const level = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,'Только начальник склада',ARRAY['role:admin']) RETURNING id", [f.main.id]);
  for (const [project, hide] of [[f.main, true], [other, false]] as const) {
    for (const done of [false, true]) {
      const list = '/projects/' + project.id + '/issues';
      const hidden = await response<Issue>(await f.request(f.admin, list, 'POST', {title: 'Секретная накладная ' + done, labels: ['секрет', 'склад']}), 201);
      if (hide) await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [hidden.id, level.rows[0]!.id]);
      if (project.id === f.main.id) await decorate(f, hidden, project.id, ctx, true, done);
      else await decorate(f, hidden, project.id, ctx, false, done);
    }
  }
  const after = await snapshot();
  for (const widget of widgets) {
    const {kind} = widget;
    for (const suffix of ['', '/single']) {
      const key = widget.id + suffix;
      const original = before.get(key)!;
      const result = after.get(key)!;
      assert.ok(result, kind + suffix);
      const rows = result.rows.map((row, index) => {
        const previous = original.rows[index];
        if (kind === 'averageAge' && typeof row.value === 'number' && typeof previous?.value === 'number') {
          // Current-bucket age advances with the wall clock. The cohort and prior buckets stay identical.
          assert.ok(Math.abs(row.value - previous.value) < 0.001, 'visible average age must not change');
          return {...row, value: previous.value};
        }
        if (kind === 'sprintBurndown' && typeof row.at === 'string' && typeof previous?.at === 'string' && row.at !== previous.at) {
          // The open sprint's last point and ideal projection follow the request clock.
          assert.equal(typeof previous.remaining, 'number');
          assert.ok(original.rows.slice(index + 1).every(point => point.remaining === null));
          assert.ok(Math.abs(Date.parse(row.at) - Date.parse(previous.at)) < 60_000);
          assert.ok(Math.abs(Number(row.ideal) - Number(previous.ideal)) < 0.001);
          return {...row, at: previous.at, ideal: previous.ideal!};
        }
        return row;
      });
      assert.deepEqual({...result, rows}, original, kind + suffix);
    }
  }
});
