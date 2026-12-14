import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardIssue, BoardOverview, Page, QueryIssue } from '@taskcup/shared';
import type { TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { perfSources, seedPortion } from './perf-datasets';
import { perfStatsModes } from './perf-stats';

const samples = 25;
const hasBoardIssueCounts = "SELECT 1 WHERE to_regclass('board_issue_counts') IS NOT NULL";

function p95(values: number[]) {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
}

function compositionDataset(keys: string[], includeReleases: boolean): TestDataset {
  const projectSize = 200_000 / keys.length;
  return {
    name: 'boardcomposition' + keys.length,
    sources: [__filename, ...perfSources],
    async build(pool) {
      const {rows: people} = await pool.query<{id: string}>(
        `INSERT INTO users(email,name)
         SELECT 'warehouse-perf-'||n||'@example.test','Регистратор поставок № '||n
         FROM generate_series(1,17) n RETURNING id`,
      );
      const actors = people.map(({id}) => id);
      const {rows: projects} = await pool.query<{id: string}>(
        `INSERT INTO projects(key,name,lead_id)
         SELECT key,'Распределительный центр '||key,$1 FROM unnest($2::text[]) key ORDER BY key RETURNING id`,
        [actors[0], keys],
      );
      const {rows: [sprint]} = await pool.query<{id: string}>(
        `INSERT INTO board_sprints(project_id,board_id,name,status,started_at)
         SELECT project_id,id,'Ноябрьские поставки','active',now() FROM boards WHERE project_id=$1 RETURNING id`,
        [projects[0]!.id],
      );
      await pool.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
      await pool.query('ALTER TABLE query_document_issue_rows SET (autovacuum_enabled=false)');
      await pool.query('ALTER TABLE board_sprint_history SET (autovacuum_enabled=false)');
      if ((await pool.query(hasBoardIssueCounts)).rowCount)
        await pool.query('ALTER TABLE board_issue_counts SET (autovacuum_enabled=false)');
      const chunkSize = 10_000;
      for (const {id} of projects) {
        await pool.query("INSERT INTO project_members SELECT $1,id,'member' FROM unnest($2::uuid[]) id", [id, actors]);
        for (let first = 1; first <= projectSize; first += chunkSize) {
          await pool.query(
            `WITH catalogue AS (
               SELECT ARRAY(SELECT id FROM issue_types WHERE project_id=$1 AND NOT (epic OR subtask) ORDER BY position,id) AS types,
                      ARRAY(SELECT id FROM issue_priorities ORDER BY position,id) AS priorities,
                      (SELECT id FROM issue_statuses WHERE project_id=$1 AND is_default) AS todo,
                      (SELECT id FROM issue_statuses WHERE project_id=$1 AND category='in_progress' ORDER BY position,id LIMIT 1) AS active,
                      (SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done' ORDER BY position,id LIMIT 1) AS done
             )
             INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id,labels,story_points,board_sprint_id)
             SELECT $1,n,CASE WHEN n%3=0 THEN 'Проверить маркировку опломбированных контейнеров № '
                      ELSE 'Сверить накладную и подтвердить приёмку рейса № ' END || n,
                    types[1+(n/7)%cardinality(types)],
                    CASE WHEN n%19<4 THEN coalesce(active,todo) WHEN n%19=4 THEN coalesce(done,todo) ELSE todo END,
                    priorities[1+(n/13)%cardinality(priorities)],($2::uuid[])[1+n%cardinality($2::uuid[])],
                    CASE WHEN n%3<>0 THEN ($2::uuid[])[1+(n/17)%cardinality($2::uuid[])] END,
                    CASE WHEN n%4=0 THEN ARRAY['отменено'] ELSE ARRAY['рейс','доставка'] END ||
                      ARRAY[(ARRAY['море','железная дорога','автомобиль','авиа','склад','таможня','терминал','курьер'])[1+(n/11)%8]],
                    (n%11)*0.5,CASE WHEN n<=$6 THEN $3::uuid END
             FROM catalogue CROSS JOIN generate_series($4::int,$5::int) n`,
            [id, actors, sprint!.id, first, Math.min(first + chunkSize - 1, projectSize), 2_000 / keys.length],
          );
        }
        await pool.query(
          `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,labels,parent_id,story_points)
           SELECT $1,$2+n,'Сверить количество коробок по накладной № '||n,t.id,p.status_id,p.priority_id,$3,
                  ARRAY['рейс','доставка'],p.id,0.5
           FROM generate_series(1,1500) n
           JOIN issues p ON p.project_id=$1 AND p.number=
             CASE WHEN n<=30 THEN n*3 ELSE $2-1500+n END
           CROSS JOIN LATERAL (
             SELECT id FROM issue_types WHERE project_id=$1 AND subtask ORDER BY id LIMIT 1
           ) t`,
          [id, projectSize, actors[0]],
        );
      }
      if (includeReleases) {
        await pool.query('ALTER TABLE release_issue_versions SET (autovacuum_enabled=false)');
        await pool.query('ALTER TABLE release_versions SET (autovacuum_enabled=false)');
        const {rows: releases} = await pool.query<{id: string; project_id: string}>(`
          INSERT INTO release_versions(project_id,name,released,position)
          SELECT id,'Закрытые поставки ноября',true,1 FROM projects WHERE key=ANY($1::text[])
          RETURNING id,project_id`, [keys]);
        for (const release of releases) {
          for (let first = 1; first <= projectSize; first += seedPortion) {
            await pool.query(`
              INSERT INTO release_issue_versions(issue_id,project_id,version_id,field)
              SELECT i.id,i.project_id,$2,'fixVersions' FROM issues i
              WHERE i.project_id=$1 AND i.number BETWEEN $3 AND $4 AND (i.number>2 OR i.project_id<>$5)`,
            [release.project_id, release.id, first, first + seedPortion - 1, projects[0]!.id]);
          }
        }
        await pool.query(`
          UPDATE issues i SET status_id=s.id,labels=i.labels || ARRAY['контроль выпуска']
          FROM issue_statuses s WHERE i.project_id=$1 AND i.number<=3 AND s.project_id=i.project_id AND s.category='done'`,
        [projects[0]!.id]);
        await pool.query(`
          WITH pending AS (
            INSERT INTO release_versions(project_id,name,position)
            VALUES ($1,'Следующая смена',2) RETURNING id,project_id
          )
          INSERT INTO release_issue_versions(issue_id,project_id,version_id,field)
          SELECT i.id,i.project_id,v.id,'fixVersions' FROM issues i JOIN pending v USING(project_id) WHERE i.number=2`,
        [projects[0]!.id]);
      }
    },
  };
}

const variants = [
  ['CENTRAL'],
  ['EAST', 'WEST'],
  ['KXA', 'KXB', 'KXC', 'KXD', 'KXE', 'KXF', 'KXG', 'KXH', 'KXI', 'KXJ'],
];
for (const keys of variants) for (const mode of perfStatsModes()) {
  const label = keys.length + ' projects / 200,000 issues plus subtasks, ' + mode;
  const projectFilter = 'project IN (' + keys.join(', ') + ')';
  const dataset = compositionDataset(keys, keys.length === 10);
  test((keys.length === 1 ? 'Project Scrum board with subtasks, ' : 'Shared Scrum board with subtasks, ') + label, async t => {
    for (let iteration = 1; iteration <= 3; iteration++) await t.test('run ' + iteration, async t => {
      const f = await issueFixture(t, undefined, dataset);
      const {rows: [sprint]} = await f.db.pool.query<{id: string; board_id: string}>("SELECT id,board_id FROM board_sprints WHERE status='active'");
      await f.db.pool.query(
        "INSERT INTO project_members SELECT id,$1,'admin' FROM projects WHERE key=ANY($2::text[])", [f.admin.id, keys],
      );
      let boardId = sprint!.board_id;
      if (keys.length > 1) {
        const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
          name: 'Поставки обоих складов', q: projectFilter + ' AND labels != "отменено"',
          share: {kind: 'all'},
        }), 201);
        const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
          name: 'Координация поставок', kind: 'scrum', filterId,
        }), 201);
        boardId = board.id;
      }
      const path = '/boards/' + boardId;
      if (mode === 'fresh') {
        for (const name of ['issues', 'query_document_issue_rows', 'board_sprint_history'])
          await f.db.pool.query('ANALYZE ' + name);
        if ((await f.db.pool.query(hasBoardIssueCounts)).rowCount) await f.db.pool.query('ANALYZE board_issue_counts');
      }
      const boardCards = path + '/cards?limit=50&sprintId=' + sprint!.id;
      const overview = path + '/overview?sprintId=' + sprint!.id;
      const backlogOverview = path + '/overview';
      const backlog = path + '/cards?limit=50&view=backlog';
      const card = path + '/cards/';
      const search = '/query/search?' + new URLSearchParams({
        q: projectFilter + ' AND (sprint IS EMPTY OR sprint NOT IN closedSprints()) ORDER BY sprint ASC',
        limit: '50',
      });
      const {rows: [expected]} = await f.db.pool.query<{active: number; count: number; points: number}>(`
        SELECT count(*) FILTER (WHERE CASE WHEN t.subtask THEN parent.board_sprint_id ELSE i.board_sprint_id END=$3)::int AS active,
          count(*) FILTER (WHERE NOT t.subtask AND i.board_sprint_id IS NULL AND s.category<>'done')::int AS count,
          coalesce(sum(i.story_points::numeric)
            FILTER (WHERE NOT t.subtask AND i.board_sprint_id IS NULL AND s.category<>'done'),0)::double precision AS points
        FROM issues i JOIN projects p ON p.id=i.project_id
        JOIN issue_types t ON t.id=i.type_id AND NOT t.epic
        JOIN issue_statuses s ON s.id=i.status_id
        LEFT JOIN issues parent ON t.subtask AND i.parent_id=parent.id
        WHERE p.key=ANY($1::text[]) AND ($2::boolean OR NOT i.labels @> ARRAY['отменено'])
          AND i.deleted_at IS NULL AND i.archived_at IS NULL`,
      [keys, keys.length === 1, sprint!.id]);
      assert.ok(expected && expected.active > 1000 && expected.count > 100_000);
      const {items: [first]} = await response<Page<BoardIssue>>(await f.request(f.admin, boardCards), 200);
      assert.ok(first);
      const cardId = first.id;
      const cardUrl = card + cardId + '?sprintId=' + sprint!.id;
      const measurements = {
        active: [] as number[], backlog: [] as number[], backlogCards: [] as number[],
        backlogCounts: [] as number[], lookup: [] as number[], search: [] as number[],
      };
      const timed = async <T>(run: () => Promise<T>, into: number[], index: number) => {
        const start = performance.now();
        const result = await run();
        if (index >= 5) into.push(performance.now() - start);
        return result;
      };
      for (let index = 0; index < samples + 5; index++) {
        const [{items, nextCursor}, totals] = await timed(() => Promise.all([
          f.request(f.admin, boardCards).then(r => response<Page<BoardIssue>>(r, 200)),
          f.request(f.admin, overview).then(r => response<BoardOverview>(r, 200)),
        ]), measurements.active, index);
        assert.ok(nextCursor && items.length === 50);
        assert.equal(totals.columns.reduce((sum, {count}) => sum + count, 0), expected.active);
        assert.ok(totals.backlog.every(bucket => bucket.sprintId === sprint!.id));
        const [page, backlogTotals] = await timed(() => Promise.all([
          timed(() => f.request(f.admin, backlog).then(r => response<Page<BoardIssue>>(r, 200)), measurements.backlogCards, index),
          timed(() => f.request(f.admin, backlogOverview).then(r => response<BoardOverview>(r, 200)), measurements.backlogCounts, index),
        ]), measurements.backlog, index);
        assert.deepEqual(backlogTotals.backlog.find(bucket => bucket.sprintId === null), {
          sprintId: null, count: expected.count, points: expected.points,
        });
        assert.equal(backlogTotals.columns.reduce((sum, {count}) => sum + count, 0), expected.active);
        assert.equal(page.items.length, 50);
        assert.ok(page.nextCursor && new Set(page.items.map(({key}) => key.split('-')[0])).size >= Math.min(keys.length, 2));
        const lookup = await timed<{items: BoardIssue[]}>(() => f.request(f.admin, cardUrl)
          .then(r => response<{items: BoardIssue[]}>(r, 200)), measurements.lookup, index);
        assert.equal(lookup.items[0]?.id, cardId);
        const matches = await timed<Page<QueryIssue>>(() => f.request(f.admin, search)
          .then(r => response<Page<QueryIssue>>(r, 200)), measurements.search, index);
        assert.ok(matches.nextCursor && matches.items.length === 50);
      }
      const active = p95(measurements.active);
      const queued = p95(measurements.backlog);
      const single = p95(measurements.lookup);
      const tql = p95(measurements.search);
      t.diagnostic(`HTTP p95 active cards and overview=${active.toFixed(1)} ms, backlog=${queued.toFixed(1)} ms, card=${single.toFixed(1)} ms, sprint TQL=${tql.toFixed(1)} ms`);
      t.diagnostic(`Backlog HTTP p95 cards=${p95(measurements.backlogCards).toFixed(1)} ms, overview=${p95(measurements.backlogCounts).toFixed(1)} ms`);
      assert.ok(active < 300 && queued < 300 && single < 100 && tql < 300 && p95(measurements.backlogCounts) < 200, 'Board pages, individual cards and sprint TQL meet HTTP p95 budgets');
    });
  });
  if (keys.length === 10) test('Kanban release visibility with no project clause, ' + label, async t => {
    for (let iteration = 1; iteration <= 3; iteration++) await t.test('run ' + iteration, async t => {
      const f = await issueFixture(t, undefined, dataset);
      await f.db.pool.query(
        "INSERT INTO project_members SELECT id,$1,'admin' FROM projects WHERE key=ANY($2::text[])", [f.admin.id, keys],
      );
      if (mode === 'fresh') for (const name of ['issues', 'release_issue_versions', 'release_versions'])
        await f.db.pool.query('ANALYZE ' + name);
      const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
        name: 'Готовность выпуска по накладным', q: 'labels = "контроль выпуска"', share: {kind: 'all'},
      }), 201);
      const board = await response<Board>(await f.request(f.admin, '/boards', 'POST', {
        name: 'Проверка выпуска', kind: 'kanban', projectId: f.main.id, filterId,
      }), 201);
      const path = '/boards/' + board.id;
      const overviewMs: number[] = [];
      const cardMs: number[] = [];
      for (let index = 0; index < samples + 5; index++) {
        const start = performance.now();
        const overview = await response<BoardOverview>(await f.request(f.admin, path + '/overview'), 200);
        const cardsAt = performance.now();
        const {items} = await response<Page<BoardIssue>>(await f.request(f.admin, path + '/cards?limit=50'), 200);
        if (index >= 5) {
          overviewMs.push(cardsAt - start);
          cardMs.push(performance.now() - cardsAt);
        }
        assert.equal(overview.columns.at(-1)?.count, 2);
        assert.deepEqual(items.map(({key}) => key), ['KXA-1', 'KXA-2']);
      }
      const overview = p95(overviewMs);
      const cards = p95(cardMs);
      t.diagnostic(`Kanban HTTP p95 overview=${overview.toFixed(1)} ms, cards=${cards.toFixed(1)} ms`);
      assert.ok(overview < 200 && cards < 200, 'Kanban aggregates release visibility within the board filter');
    });
  });
}
