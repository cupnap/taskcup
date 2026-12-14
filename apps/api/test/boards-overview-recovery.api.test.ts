import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BoardOverview, Issue} from '@taskcup/shared';
import {Backfills} from '../src/core/backfills';
import {BoardCountRecovery} from '../src/modules/boards/count-backfill';
import {drainBackfills} from './backfill-fixture';
import {issueFixture, response} from './issues-fixture';

type Backlog = BoardOverview['backlog'];
const sorted = (rows: Backlog) => [...rows].sort((a, b) => String(a.sprintId).localeCompare(String(b.sprintId)));

test('Lost unlogged counters fall back to the issues and are rebuilt with the edits made meanwhile', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  await f.app.get(Backfills).onModuleDestroy();
  const label = 'проверено на складе';
  const issues: Issue[] = [];
  for (let n = 0; n < 12; n++) issues.push(await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить накладную рейса № ' + n, labels: n % 3 ? [label] : [], assigneeId: n % 2 ? f.member.id : f.admin.id,
  }), 201));
  // More issues than one backfill portion, so a rebuild can be lost halfway.
  await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id,labels)
    SELECT i.project_id,1000+n,'Партия груза № '||n,i.type_id,i.status_id,i.priority_id,i.author_id,
      CASE WHEN n%3=0 THEN i.assignee_id END,CASE WHEN n%4=0 THEN ARRAY[$2] ELSE '{}' END
    FROM issues i CROSS JOIN generate_series(1,600) n WHERE i.id=$1`, [issues[0]!.id, label]);
  const {rows: [board]} = await pool.query<{id: string}>("SELECT id FROM boards WHERE project_id=$1 AND kind='scrum'", [f.main.id]);
  const variants = [
    {suffix: '', where: 'true'},
    {suffix: '?mine=true', where: 'i.assignee_id=c.uid'},
    {suffix: '?label=' + encodeURIComponent(label), where: 'i.labels @> ARRAY[c.label]'},
  ];
  const check = async (stage: string) => {
    for (const {suffix, where} of variants) {
      const overview = await response<BoardOverview>(await f.request(f.admin, '/boards/' + board!.id + '/overview' + suffix), 200);
      const {rows} = await pool.query<Backlog[number]>(`
        WITH c AS (SELECT $1::uuid AS project,$2::uuid AS uid,$3::text AS label)
        SELECT sp.id AS "sprintId",count(*) FILTER (WHERE ${where})::int AS count,
          coalesce(sum(i.story_points::numeric) FILTER (WHERE ${where}),0)::double precision AS points
        FROM issues i JOIN issue_types it ON it.id=i.type_id AND NOT it.epic AND NOT it.subtask
        JOIN issue_statuses st ON st.id=i.status_id
        LEFT JOIN board_sprints sp ON sp.id=i.board_sprint_id AND sp.deleted_at IS NULL
        CROSS JOIN c WHERE i.project_id=c.project AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND ((sp.id IS NULL AND st.category<>'done') OR sp.status IN ('planned','active'))
        GROUP BY sp.id`, [f.main.id, f.admin.id, label]);
      assert.deepEqual(sorted(overview.backlog), sorted(rows), stage + ' ' + (suffix || 'all'));
    }
  };
  await check('filled');

  // Crash recovery and a promoted standby start every unlogged table empty.
  const unlogged = await pool.query<{name: string}>(
    "SELECT relname AS name FROM pg_class WHERE relname LIKE 'board_issue_count%' AND relkind='r' ORDER BY 1");
  const lose = () => pool.query('TRUNCATE ' + unlogged.rows.map(({name}) => name).join(','));
  await lose();
  await response<Issue>(await f.request(f.admin, '/issues/' + issues[0]!.key, 'PATCH', {labels: [label]}), 200);
  await check('lost');

  const recovery = f.app.get(BoardCountRecovery);
  await recovery.onModuleDestroy();
  await recovery.restart();
  const {rows: [job]} = await pool.query<{completed: boolean}>(
    "SELECT completed_at IS NOT NULL AS completed FROM core_backfills WHERE name='boards.overview_counts'");
  assert.equal(job!.completed, false, 'the lost counters restart their backfill');
  assert.equal(await recovery.restart(), false, 'a pending backfill is not restarted again');
  await response<Issue>(await f.request(f.admin, '/issues/' + issues[1]!.key, 'PATCH', {assigneeId: f.admin.id}), 200);
  await check('rebuilding');

  // The counters are lost again halfway through the rebuild.
  assert.equal(await f.app.get(Backfills).step(), true);
  await lose();
  await check('lost while rebuilding');
  assert.equal(await recovery.restart(), true, 'a lost partial rebuild starts again from the first issue');
  await response<Issue>(await f.request(f.admin, '/issues/' + issues[3]!.key, 'PATCH', {labels: [label, 'пломба']}), 200);

  await drainBackfills(f.app.get(Backfills));
  const {rows: [state]} = await pool.query<{ready: boolean; counted: string}>(`
    SELECT EXISTS (SELECT FROM board_issue_count_ready WHERE complete) AS ready,
      (SELECT sum(issue_count) FROM board_issue_counts WHERE project_id=$1 AND person_kind=0 AND label IS NULL) AS counted`,
    [f.main.id]);
  assert.equal(state!.ready, true);
  assert.equal(Number(state!.counted), issues.length + 600, 'each issue is counted once after the rebuild');
  await response<Issue>(await f.request(f.admin, '/issues/' + issues[2]!.key, 'PATCH', {labels: []}), 200);
  await check('rebuilt');
  assert.equal(await recovery.restart(), false, 'complete counters are not rebuilt');
});
