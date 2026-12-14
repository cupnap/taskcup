import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Board, BoardIssue, BoardMoveResult, BoardOverview, BoardSummary, Page, Sprint } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import {perfStatsModes} from './perf-stats';

const backlogSize = 20_000;
const sprintSize = 2_000;
const warmups = 10;
const samples = 60;

async function timings(run: (index: number) => Promise<void>) {
  const values: number[] = [];
  for (let index = 0; index < warmups + samples; index++) {
    const start = performance.now();
    await run(index);
    if (index >= warmups) values.push(performance.now() - start);
  }
  values.sort((a, b) => a - b);
  return {p95: values[Math.ceil(samples * 0.95) - 1]!, max: values.at(-1)!};
}

async function seedIssues(
  db: Awaited<ReturnType<typeof issueFixture>>['db'], projectId: string, authorId: string, sprintId: string, backlogRows: number,
) {
  await db.pool.query(
    `WITH config AS (
      SELECT t.id AS type_id,r.id AS priority_id,
        array_agg(s.id ORDER BY s.position) FILTER (WHERE s.category<>'done') AS backlog,
        array_agg(s.id ORDER BY s.position) AS statuses
      FROM issue_types t CROSS JOIN issue_priorities r
      JOIN issue_statuses s ON s.project_id=$1
      WHERE t.project_id=$1 AND t.is_default AND r.is_default GROUP BY t.id,r.id
    )
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,labels,story_points,board_sprint_id)
    SELECT $1,n,type_id,
      CASE WHEN n<=$4 THEN backlog[1+n%2] ELSE statuses[1+n%3] END,
      priority_id,
      CASE WHEN n%4=0 THEN 'Проверить склад и привязать накладную № '
        ELSE 'Сверить расписание доставок для филиала № ' END || n,
      $2,
      CASE WHEN n%3=0 THEN ARRAY['сверка','доставка']::text[] ELSE '{}'::text[] END,
      CASE WHEN n%7=0 THEN NULL ELSE (n%13)*0.5 END,
      CASE WHEN n>$4 THEN $3::uuid END
    FROM config CROSS JOIN generate_series(1,$4::int+$5::int) n`,
    [projectId, authorId, sprintId, backlogRows, sprintSize],
  );
}

async function activeBoard(t: TestContext, analyze: boolean) {
  const fixture = await issueFixture(t);
  const {db, main, member, request} = fixture;
  const {items: [summary]} = await response<Page<BoardSummary>>(await request(member, '/projects/' + main.id + '/boards'), 200);
  assert.ok(summary);
  const path = '/boards/' + summary.id;
  const board = await response<Board>(await request(member, path), 200);
  const sprint = await response<Sprint>(await request(member, path + '/sprints', 'POST', {name: 'Зимний цикл приёмки'}), 201);
  if (!analyze) await db.pool.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
  await response(await request(member, path + '/sprints/' + sprint.id + '/start', 'POST'), 200);
  return {...fixture, board, sprint, path};
}

async function measureImported(t: TestContext, analyze: boolean) {
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async (t) => {
      const {db, main, member, request, board, sprint, path} = await activeBoard(t, analyze);
      await seedIssues(db, main.id, member.id, sprint.id, 0);
      if (analyze) await db.pool.query('ANALYZE issues');
      const check = async (first = false) => {
        const started = performance.now();
        const [overview, column] = await Promise.all([
          request(member, path + '/overview'),
          request(member, path + '/cards?columnId=' + board.columns[0]!.id),
        ]);
        const elapsed = performance.now() - started;
        if (first) t.diagnostic(`Imported sprint first load: ${elapsed.toFixed(2)} ms (overview ${overview.status}, cards ${column.status})`);
        const totals = await response<BoardOverview>(overview, 200);
        const page = await response<Page<BoardIssue>>(column, 200);
        assert.equal(totals.columns.reduce((sum, {count}) => sum + count, 0), sprintSize);
        assert.ok(page.items.length && page.nextCursor);
        if (first) assert.ok(elapsed < 300, 'Imported sprint first load must stay under 300 ms');
      };
      await check(true);
      const {p95} = await timings(() => check());
      t.diagnostic(`Imported sprint HTTP p95: ${p95.toFixed(2)} ms (${samples} samples, overview and cards)`);
      assert.ok(p95 < 300, 'Overview and column cards p95 must stay under 300 ms');
    });
  }
}

async function measure(t: TestContext, analyze: boolean) {
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async (t) => {
      const {db, main, member, request, board, sprint, path} = await activeBoard(t, analyze);
      await seedIssues(db, main.id, member.id, sprint.id, backlogSize);
      if (analyze) await db.pool.query('ANALYZE issues');

      const opening = async () => {
        const [settings, boards] = await Promise.all([
          request(member, path), request(member, '/projects/' + main.id + '/boards?limit=50'),
        ]);
        assert.ok((await response<Page<BoardSummary>>(boards, 200)).items.some(({id}) => id === board.id));
        return response<Board>(settings, 200);
      };
      const active = () => request(member, path + '/sprints?limit=50&status=active').then((res) => response<Page<Sprint>>(res, 200));
      const overview = () => request(member, path + '/overview').then((res) => response<BoardOverview>(res, 200));
      const scrum = await timings(async () => {
        const config = await opening();
        const totals = overview();
        const activeSprint = active();
        const [result, sprints, ...pages] = await Promise.all([
          totals, activeSprint,
          ...config.columns.map(({id}) => request(member, path + '/cards?columnId=' + id + '&limit=50')
            .then((res) => response<Page<BoardIssue>>(res, 200))),
        ] as const);
        assert.equal(sprints.items[0]?.id, sprint.id);
        assert.equal(result.activeSprintId, sprint.id);
        assert.equal(result.columns.reduce((sum, {count}) => sum + count, 0), sprintSize);
        for (const {items, nextCursor} of pages) {
          assert.equal(items.length, 50);
          assert.ok(nextCursor);
        }
      });

      const backlog = await timings(async () => {
        await opening();
        const [totals, first, sprints] = await Promise.all([
          overview(), request(member, path + '/cards?limit=50&view=backlog'), active(),
          request(member, path + '/epics?limit=50').then((res) => response(res, 200)),
          request(member, path + '/sprints?limit=50&status=planned').then((res) => response(res, 200)),
        ]);
        const {items, nextCursor} = await response<Page<BoardIssue>>(first, 200);
        const sprintItems = await response<Page<BoardIssue>>(
          await request(member, path + '/cards?limit=50&view=backlog&sprintId=' + sprints.items[0]?.id), 200,
        );
        assert.equal(sprintItems.items.length, 50);
        assert.equal(totals.backlog.find(({sprintId}) => sprintId === null)?.count, backlogSize);
        assert.equal(items.length, 50);
        assert.ok(nextCursor);
      });

      const fmt = ({p95, max}: {p95: number; max: number}) => `${p95.toFixed(2)} p95 / ${max.toFixed(2)} max`;
      t.diagnostic(`run ${run}, HTTP ms (${samples} samples): Scrum ${fmt(scrum)}; backlog ${fmt(backlog)}`);
      assert.ok(scrum.p95 < 300 && backlog.p95 < 300, 'Board and backlog p95 must stay under 300 ms');
      if (!analyze) return;

      const {items: initial} = await response<Page<BoardIssue>>(await request(member, path + '/cards?view=backlog&limit=100'), 200);
      const anchor = initial[0]!;
      const rank = await timings(async (index) => {
        const dragged = initial[index + 1]!;
        const moved = await response<BoardMoveResult>(await request(member, path + '/move', 'POST', {
          issueIds: [dragged.id], version: board.version, beforeId: anchor.id, sprintId: null,
        }), 200);
        assert.equal(moved.kind, 'moved');
        if (moved.kind === 'moved') assert.equal(moved.items[0]?.id, dragged.id);
      });
      const reordered = await response<Page<BoardIssue>>(
        await request(member, path + '/cards?view=backlog&limit=100'), 200,
      );
      assert.equal(reordered.items[warmups + samples]?.id, anchor.id, 'Rebalancing preserves insertion before the anchor');
      const {items: sprintCards} = await response<Page<BoardIssue>>(await request(member, path + '/cards?limit=100'), 200);
      const column = board.columns.at(-1)!;
      const move = await timings(async (index) => {
        const dragged = sprintCards[index]!;
        const target = dragged.columnId === column.id ? board.columns[0]! : column;
        const moved = await response<BoardMoveResult>(await request(member, path + '/move', 'POST', {
          issueIds: [dragged.id], version: board.version, columnId: target.id, activeSprintId: sprint.id,
        }), 200);
        assert.equal(moved.kind, 'moved');
        if (moved.kind === 'moved') assert.equal(moved.items[0]?.columnId, target.id);
      });
      t.diagnostic(`run ${run}, HTTP ms (${samples} samples): rank ${fmt(rank)}; transition ${fmt(move)}`);
      assert.ok(rank.max < 50 && move.max < 50, 'Every measured rank and cross-column move must stay under 50 ms');
    });
  }
}

async function measureQuickFilter(t: TestContext, analyze: boolean) {
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async (t) => {
      const {db, main, member, admin, request, board, sprint, path} = await activeBoard(t, analyze);
      const configured = await response<Board>(await request(admin, path, 'PATCH', {
        name: board.name, version: board.version, swimlanes: board.swimlanes, columns: board.columns,
        quickFilters: [{name: 'Приёмка накладных', q: 'labels = "сверка" OR summary ~ "накладную"'}],
      }), 200);
      await seedIssues(db, main.id, member.id, sprint.id, backlogSize);
      if (analyze) await db.pool.query('ANALYZE issues');

      const filter = 'quickFilterId=' + configured.quickFilters[0]!.id;
      const expected = Array.from({length: sprintSize}, (_, index) => backlogSize + index + 1)
        .filter((number) => number % 3 === 0 || number % 4 === 0).length;
      const check = async () => {
        const [overview, ...pages] = await Promise.all([
          request(member, path + '/overview?' + filter).then((res) => response<BoardOverview>(res, 200)),
          ...board.columns.map(({id}) => request(member, path + '/cards?' + filter + '&columnId=' + id + '&limit=50')
            .then((res) => response<Page<BoardIssue>>(res, 200))),
        ] as const);
        assert.equal(overview.columns.reduce((sum, {count}) => sum + count, 0), expected);
        assert.equal(overview.columns.reduce((sum, {wipCount}) => sum + wipCount, 0), expected);
        for (const page of pages) {
          assert.equal(page.items.length, 50);
          assert.ok(page.nextCursor);
          assert.ok(page.items.every(({key}) => {
            const number = Number(key.slice(key.lastIndexOf('-') + 1));
            return number % 3 === 0 || number % 4 === 0;
          }));
        }
      };
      const {p95} = await timings(check);
      t.diagnostic(`Quick-filter board overview and columns HTTP p95: ${p95.toFixed(2)} ms (${samples} samples)`);
      assert.ok(p95 < 300, 'A board with an active quick filter must stay under 300 ms p95');
    });
  }
}

for (const mode of perfStatsModes()) {
  const analyze = mode === 'fresh';
  const stats = analyze ? 'after ANALYZE' : 'without ANALYZE';
  test('a newly imported active sprint serves overview and column cards ' + stats, (t) => measureImported(t, analyze));
  test('board with an active TQL quick filter ' + stats, (t) => measureQuickFilter(t, analyze));
  test('Agile HTTP budgets with 2,000 sprint cards and 20,000 backlog issues ' + stats, (t) => measure(t, analyze));
}
