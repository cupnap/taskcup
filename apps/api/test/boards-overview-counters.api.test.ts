import assert from 'node:assert/strict';
import { test } from 'node:test';
import {Client} from 'pg';
import type { Board, BoardOverview, Issue, Sprint } from '@taskcup/shared';
import { allowViewerAssignment, issueFixture, response, type IssueTestUser } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const always = ' AND created >= "2000-01-01"';

async function invariant(f: Fixture, label: string) {
  const dimensions = 'project_id,status_id,type_id,security_level_id,board_sprint_id,priority_id';
  const {rows} = await f.db.pool.query(`
      WITH truth AS (
        SELECT ${dimensions},person.kind,person.id,keys.label,keys.second_label,
          count(*)::numeric AS c,sum(coalesce(story_points::numeric,0)) AS p
        FROM issues i CROSS JOIN LATERAL (
          VALUES (0,NULL::uuid),(1,i.assignee_id),(2,i.author_id),
            (3,CASE WHEN i.author_id=i.assignee_id THEN i.author_id END)
        ) person(kind,id)
        CROSS JOIN LATERAL (
          WITH tags AS (SELECT DISTINCT tag COLLATE "C" AS tag FROM unnest(i.labels) tag)
          SELECT NULL::text AS label,NULL::text AS second_label
          UNION ALL SELECT tag,NULL FROM tags
          UNION ALL SELECT a.tag,b.tag FROM tags a JOIN tags b ON a.tag<b.tag
        ) keys
        WHERE i.deleted_at IS NULL AND i.archived_at IS NULL AND (person.kind<>3 OR person.id IS NOT NULL)
        GROUP BY 1,2,3,4,5,6,7,8,9,10
      ), have AS (
        SELECT ${dimensions},person_kind,person_id,label,second_label,sum(issue_count)::numeric AS c,sum(points) AS p
        FROM board_issue_counts GROUP BY 1,2,3,4,5,6,7,8,9,10
        HAVING sum(issue_count)<>0 OR sum(points)<>0
      )
      (SELECT 'missing' AS side,* FROM (SELECT * FROM truth EXCEPT SELECT * FROM have) missing)
      UNION ALL (SELECT 'extra',* FROM (SELECT * FROM have EXCEPT SELECT * FROM truth) extra)`);
  assert.deepEqual(rows, [], 'aggregate invariant after ' + label);
}

function normal(overview: BoardOverview) {
  return {
    backlog: [...overview.backlog].sort((a, b) => String(a.sprintId).localeCompare(String(b.sprintId))),
    columns: overview.columns.map(({count, points, wipCount}) => ({count, points, wipCount})),
  };
}

test('Board counters: the project board summary equals the issue-level path after moves, closures, visibility and filter changes', async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const ware = await f.project('WARE');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member'),($1,$3,'viewer')", [ware.id, f.member.id, f.viewer.id]);
  const scoped = await f.user('Пётр Ограниченный');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [f.main.id, scoped.id]);
  const {rows: types} = await f.db.pool.query<{id: string; subtask: boolean}>(
    'SELECT id,subtask FROM issue_types WHERE project_id=$1 AND NOT epic ORDER BY position,id', [f.main.id]);
  const {rows: statuses} = await f.db.pool.query<{id: string; category: string}>(
    'SELECT id,category FROM issue_statuses WHERE project_id=$1 ORDER BY position,id', [f.main.id]);
  const {rows: priorities} = await f.db.pool.query<{id: string; name: string}>('SELECT id,name FROM issue_priorities ORDER BY position');
  const normalTypes = types.filter(({subtask}) => !subtask);
  const subtaskType = types.find(({subtask}) => subtask)!;
  const boards = '/projects/' + f.main.id + '/boards';
  const filterBoard = async (name: string, q: string) => {
    const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {name, q, share: {kind: 'all'}}), 201);
    return {board: await response<Board>(await f.request(f.admin, boards, 'POST', {name, kind: 'scrum', filterId}), 201), filterId};
  };
  let project = await response<Board>(await f.request(f.admin, boards, 'POST', {name: 'Проектная доска склада', kind: 'scrum'}), 201);
  assert.ok(!project.filterId);
  let reference = (await filterBoard('Контроль проектной доски', 'project = SHIP' + always)).board;
  const shared = await filterBoard('Два склада без отмен', 'project in (SHIP, WARE) AND labels != "отменено"');
  const sharedRef = await filterBoard('Два склада без отмен (контроль)', 'project in (SHIP, WARE) AND labels != "отменено"' + always);
  const quick = [
    {name: 'Срочные', q: 'labels = "срочно"'},
    {name: 'Мои', q: 'assignee = currentUser()'},
    {name: 'Склад', q: 'summary ~ "склад"'},
    {name: 'Высокий', q: 'priority = "' + priorities[0]!.name + '"'},
  ];
  const configure = async (board: Board) => response<Board>(await f.request(f.admin, '/boards/' + board.id, 'PATCH', {
    name: board.name, version: board.version, swimlanes: 'none', columns: board.columns, quickFilters: quick}), 200);
  project = await configure(project);
  reference = await configure(reference);
  const overview = async (board: Board, actor: IssueTestUser, params = '') => {
    const res = await f.request(actor, '/boards/' + board.id + '/overview' + params);
    assert.ok(res.status < 500, 'overview ' + res.status + ' ' + await res.clone().text());
    return {status: res.status, body: res.status === 200 ? normal(await res.json() as BoardOverview) : await res.json()};
  };
  const quickId = (board: Board, name: string) => board.quickFilters.find(q => q.name === name)!.id;
  const same = async (label: string, a: Awaited<ReturnType<typeof overview>>, b: Awaited<ReturnType<typeof overview>>) => {
    if (a.status === 200 && b.status === 200) assert.deepEqual(a, b, label);
    else if (a.status === b.status) assert.equal(a.status, 404, label);
    else {
      // A shared filter can open without board.view on its source project.
      // It may still return issues granted individually to the reader.
      assert.equal(a.status, 404, label);
      assert.equal(b.status, 200, label);
    }
  };

  let sharedWhere = "NOT (i.labels @> ARRAY['отменено'])";
  async function checkSql(board: Board, projects: string[], where: string, label: string) {
    const actual = await overview(board,f.admin);
    assert.equal(actual.status,200,label);
    const sql = `
      WITH candidates AS (
        SELECT i.*,t.subtask,
               CASE WHEN t.subtask THEN par.board_sprint_id ELSE i.board_sprint_id END AS effective_sprint
        FROM issues i JOIN issue_types t ON t.id=i.type_id AND NOT t.epic
        LEFT JOIN issues par ON par.id=i.parent_id AND par.project_id=i.project_id
          AND par.deleted_at IS NULL AND par.archived_at IS NULL
        WHERE i.project_id=ANY($1::uuid[]) AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND (NOT t.subtask OR par.id IS NOT NULL) AND (${where})
      )
    `;
    const {rows:backlog}=await f.db.pool.query<BoardOverview['backlog'][number]>(sql+`
      SELECT sp.id AS "sprintId",count(*)::int AS count,coalesce(sum(i.story_points::numeric),0)::float8 AS points
      FROM candidates i JOIN issue_statuses st ON st.id=i.status_id
      LEFT JOIN board_sprints sp ON sp.id=i.effective_sprint AND sp.deleted_at IS NULL
      WHERE NOT i.subtask AND ((sp.id IS NULL AND st.category<>'done') OR sp.status IN ('planned','active'))
      GROUP BY sp.id`,[projects]);
    const {rows:columns}=await f.db.pool.query<BoardOverview['columns'][number]>(sql+`
      SELECT c.id AS "columnId",count(i.id)::int AS count,coalesce(sum(i.story_points::numeric),0)::float8 AS points,
        count(i.id)::int AS "wipCount",false AS "overLimit"
      FROM board_columns c
      LEFT JOIN board_column_statuses m ON m.column_id=c.id AND m.board_id=c.board_id
      LEFT JOIN (
        SELECT i.* FROM candidates i JOIN board_sprints sp ON sp.id=i.effective_sprint
        WHERE sp.deleted_at IS NULL AND sp.status='active'
      ) i ON i.status_id=m.status_id
      WHERE c.board_id=$2 AND NOT c.backlog GROUP BY c.id,c.position ORDER BY c.position
      `,[projects,board.id]);
    assert.deepEqual(actual.body,normal({backlog,columns,activeSprintId:null,activeSprintIds:[]}),label+' direct SQL');
    t.diagnostic('SQL phase '+label+' backlog='+backlog.map(r=>r.count).join(',')+' columns='+columns.map(r=>r.count).join(','));
  }

  const compare = async (label: string) => {
    await checkSql(project,[f.main.id],'true',label+' project');
    await checkSql(shared.board,[f.main.id,ware.id],sharedWhere,label+' shared');

    await invariant(f, label);
    for (const actor of [f.admin, f.member, f.viewer, scoped, f.outsider]) {
      const params = ['', '?mine=true', '?label=' + encodeURIComponent('срочно'), '?assigneeId=' + f.member.id,
        '?assigneeId=unassigned', '?mine=true&assigneeId=' + actor.id.toUpperCase()];
      for (const param of params) {
        await same(`${label} project ${param} ${actor.id}`, await overview(project, actor, param), await overview(reference, actor, param));
      }
      for (const {name} of quick) {
        await same(`${label} quick ${name} ${actor.id}`, await overview(project, actor, '?quickFilterId=' + quickId(project, name)),
          await overview(reference, actor, '?quickFilterId=' + quickId(reference, name)));
      }
      await same(`${label} shared ${actor.id}`, await overview(shared.board, actor), await overview(sharedRef.board, actor));
    }
  };
  const issues: Issue[] = [];
  const labelSets = [[], ['срочно'], ['отменено'], ['срочно', 'склад'], ['склад', 'срочно'], ['рейс', 'доставка', 'срочно'], ['таможня']];
  const assignees = [f.admin, f.member, f.viewer, scoped, null];
  for (let n = 0; n < 36; n++) {
    const author = [f.admin, f.member][n % 2]!;
    const res = await f.request(author, f.list, 'POST', {
      title: (n % 3 ? 'Склад: сверить накладную № ' : 'Рейс: подтвердить окно № ') + n,
      labels: labelSets[n % labelSets.length], assigneeId: assignees[n % assignees.length]?.id ?? null,
      typeId: normalTypes[n % normalTypes.length]!.id, priorityId: priorities[n % priorities.length]!.id,
      extensions: n % 4 ? {storyPoints: (n % 7) + 0.5} : undefined,
    });
    issues.push(await response<Issue>(res, 201));
  }
  for (let n = 0; n < 6; n++) {
    issues.push(await response<Issue>(await f.request(f.member, f.list, 'POST', {
      title: 'Подзадача склада № ' + n, parentId: issues[n * 2]!.id, typeId: subtaskType.id, labels: labelSets[n % 3],
      extensions: {storyPoints: 1},
    }), 201));
  }
  issues.push(await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить накладную запасного маршрута', labels: ['склад', 'таможня'],
  }), 201));
  for (let n = 0; n < 6; n++) {
    await response(await f.request(f.member, '/projects/' + ware.id + '/issues', 'POST', {title: 'Второй склад № ' + n, labels: labelSets[n]}), 201);
  }
  assert.deepEqual(await overview(project, f.outsider), await overview({...project, id: '00000000-0000-4000-8000-000000000001'}, f.outsider));
  assert.equal((await overview(project, f.member)).status, 200);
  assert.equal((await f.request(f.admin, '/boards/malformed/overview')).status, 400);
  await compare('create');
  const path = '/boards/' + project.id;
  const fresh = async () => (project = await response<Board>(await f.request(f.admin, path), 200));
  const s1 = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Ночная смена'}), 201);
  const s2 = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Утренняя смена'}), 201);
  await response(await f.request(f.admin, path + '/move', 'POST', {version: (await fresh()).version,
    issueIds: issues.slice(0, 10).filter((_, i) => i % 2 === 0 || i < 4).map(({id}) => id), sprintId: s1.id}), 200);
  await response(await f.request(f.admin, path + '/move', 'POST', {version: (await fresh()).version,
    issueIds: issues.slice(10, 16).map(({id}) => id), sprintId: s2.id}), 200);
  await compare('sprint planning');
  await response(await f.request(f.admin, path + '/sprints/' + s1.id + '/start', 'POST'), 200);
  const progress = statuses.find(({category}) => category === 'in_progress')!;
  const done = statuses.find(({category}) => category === 'done')!;
  for (const [n, status] of [[0, progress], [2, done], [4, done], [11, done], [20, done], [21, progress], [37, done]] as const) {
    const res = await f.request(f.admin, '/issues/' + issues[n]!.key, 'PATCH', {statusId: status.id});
    assert.ok(res.status < 500, 'transition ' + res.status);
  }
  await compare('transitions');
  { const r = await f.request(f.admin, '/issues/' + issues[22]!.key, 'PATCH', {labels: ['срочно', 'новый']}); t.diagnostic('edit 22 ' + r.status); assert.ok(r.status < 500); }
  { const r = await f.request(f.admin, '/issues/' + issues[23]!.key, 'PATCH', {priorityId: priorities[0]!.id, assigneeId: null}); t.diagnostic('edit 23 ' + r.status); assert.ok(r.status < 500); }
  { const r = await f.request(f.admin, '/issues/' + issues[24]!.key, 'PATCH', {extensions: {storyPoints: 21}}); t.diagnostic('edit 24 ' + r.status); assert.ok(r.status < 500); }
  { const r = await f.request(f.admin, '/issues/' + issues[25]!.key, 'PATCH', {typeId: normalTypes.at(-1)!.id}); t.diagnostic('edit 25 ' + r.status); assert.ok(r.status < 500); }
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только администраторы склада', principals: ['role:admin']}), 201);
  const protectedIssues = new Set([1, 12, 26]);
  for (const n of protectedIssues) await response(await f.request(f.admin, '/issues/' + issues[n]!.key + '/security', 'PUT', {levelId: level.id}), 204);
  await compare('edits and security');
  const removed = await f.request(f.admin, '/issues/' + issues[27]!.key, 'DELETE');
  assert.ok(removed.ok, 'delete ' + removed.status);
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE id=$1', [issues[28]!.id]);
  const {rows: [wareStatus]} = await f.db.pool.query<{id: string}>('SELECT id FROM issue_statuses WHERE project_id=$1 AND is_default', [ware.id]);
  const {rows: [wareType]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND NOT epic AND NOT subtask ORDER BY position LIMIT 1', [ware.id]);
  await f.db.pool.query(`UPDATE issues SET project_id=$2,number=1000,status_id=$3,type_id=$4,board_sprint_id=NULL WHERE id=$1`,
    [issues[29]!.id, ware.id, wareStatus!.id, wareType!.id]);
  await compare('delete, archive and project move');
  await response(await f.request(f.admin, path + '/sprints/' + s1.id + '/complete', 'POST', {nextSprintId: s2.id}), 200);
  await compare('sprint completion with carry-over');
  const unavailable = new Set([27, 28, 29]); // deleted, archived, or moved out of this project
  const pgQuery=Client.prototype.query;
  const conflicts:string[]=[];
  Client.prototype.query=function (this:Client,...args:unknown[]) {
    const result=(pgQuery as (...args:unknown[])=>unknown).apply(this,args);
    return result instanceof Promise ? result.catch(error=>{
      if (error?.code==='40P01' || error?.code==='40001') conflicts.push(error.code);
      throw error;
    }):result;
  } as typeof pgQuery;
  const results = await Promise.all(issues.flatMap((issue, n) =>
    unavailable.has(n) ? [] : [f.request(f.admin, '/issues/' + issue.key, 'PATCH', {
      labels: ['параллельная проверка', 'смена-' + n%4],
      assigneeId: protectedIssues.has(n) ? f.admin.id : assignees[(n+1) % assignees.length]?.id ?? null,
    })])).finally(()=>{ Client.prototype.query=pgQuery; });
  assert.equal(results.length, 40);
  t.diagnostic('SQL concurrency conflicts 40P01/40001: '+conflicts.length);
  assert.deepEqual(conflicts,[],'no transparent PostgreSQL retry of concurrent writes');
  const codes = results.map(({status}) => status);
  t.diagnostic('parallel edit statuses ' + codes.join(','));
  assert.ok(results.every(result => result.ok), 'parallel edits of distinct issues must all be accepted');
  await compare('parallel edits of distinct issues');
  const restored = await f.request(f.admin, '/issues/' + issues[27]!.key + '/restore', 'POST');
  t.diagnostic('restore ' + restored.status);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  await compare('membership revoked');
  await f.db.pool.query(`UPDATE permission_rules r SET principals=ARRAY['role:admin','author','assignee'] FROM projects p
    WHERE p.id=$1 AND p.permission_scheme_id=r.scheme_id AND r.action='issue.view'`, [f.main.id]);
  const personal = await overview(project, scoped);
  assert.equal(personal.status, 200);
  assert.ok(personal.body.backlog.some(({count}: {count: number}) => count > 0),
    'a board reader retains issues granted through their own assignment');
  await compare('personal grants');
  for (const filter of [shared.filterId, sharedRef.filterId]) {
    const q = 'project in (SHIP, WARE) AND (labels = "срочно" OR priority = "' + priorities[1]!.name + '")' + (filter === sharedRef.filterId ? always : '');
    await response(await f.request(f.admin, '/query/filters/' + filter, 'PATCH', {q}), 200);
  }
  sharedWhere = "i.labels @> ARRAY['срочно'] OR i.priority_id='" + priorities[1]!.id + "'::uuid";
  await compare('board filter changed');
});
