// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import {createTestServer} from './harness';
import {analyzePerfTables} from './perf-stats';
import {captureStatements, explain, nodes} from './query-plan-inspection';
import {planTables} from './query-plan-dataset';
import {tableNames} from './query-registry-perf-fixture';
import {queryReviewDataset, reviewKeys, reviewRoles} from './query-review-dataset';
import {readReview, retryReviewTimeout, reviewRequest} from './query-review-workload';

const hotTables = new Set<string>([
  ...planTables, 'worklog_entries', 'board_sprint_history', 'release_issue_versions', 'customfield_values', 'issue_comments',
]);

test('reviewed TQL queries preserve successful baseline totals and pagination', async t => {
  const server = await createTestServer(undefined, queryReviewDataset);
  t.after(() => server.close());
  const {pool} = server.db;
  const capture = captureStatements(t);
  const {rows: [custom]} = await pool.query<{id: string}>(
    "SELECT id FROM customfield_definitions WHERE name='Затронутые сборки'");
  const versions = 'cf[' + custom!.id + ']';
  const cases = [
    ['worklog author', reviewKeys + ' ORDER BY worklogAuthor DESC, key ASC', [23, 14, 17]],
    ['worklog date', reviewKeys + ' ORDER BY worklogDate DESC, key ASC', [23, 14, 17]],
    ['worklog comment', reviewKeys + ' ORDER BY worklogComment DESC, key ASC', [23, 14, 17]],
    ['linked project', reviewKeys + ' ORDER BY "Проект получателя" DESC, key ASC', [23, 14, 17]],
    ['limited sprint sort', reviewKeys + ' ORDER BY sprint DESC, key ASC', [23, 14, 17]],
    ['limited text', 'project = FLEET AND ' + reviewKeys + ' AND globalText ~ "диспетчерская" ORDER BY created DESC', [5, 0, 5]],
    ['comment sort', 'project = FLEET AND comment ~ "диспетчерская" ORDER BY due ASC', [49_025, 0, 49_025]],
    ['worklog filter and sort', 'project = FLEET AND worklogAuthor = "Инспектор Накладных" ORDER BY worklogAuthor', [49_025, 0, 49_025]],
    ['sprint', 'project = FLEET AND sprint = "Рейсы октября" ORDER BY sprint', [49_025, 0, 49_025]],
    ['completed sprints', 'project = FLEET AND sprint IN closedSprints() ORDER BY sprint', [147_074, 98_049, 147_074]],
    ['affected version', 'project = FLEET AND affectedVersion != "Отгрузка 4.1" ORDER BY affectedVersion DESC', [49_025, 0, 49_025]],
    ['parent', 'project = FLEET AND parent IN (FLEET-4, FLEET-8) ORDER BY parent', [143_153, 94_128, 143_153]],
    ['custom versions', 'project = FLEET AND ' + versions + ' IN ("Отгрузка 4.0", "Отгрузка 4.1") ORDER BY ' + versions,
      [147_074, 98_049, 147_074]],
  ] as const;

  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(pool, mode, tableNames);
    for (const [name, q, counts] of cases) {
      await t.test(mode + ' ' + name, async probe => {
        const failures = [];
        for (const [i, role] of reviewRoles.entries()) {
          const run = async (endpoint: 'count' | 'search') => (await retryReviewTimeout(
            () => capture(() => reviewRequest(server.base, role, endpoint, q, 7)), ({result}) => result)).last;
          const {result: first, statements: pageSql} = await run('search');
          const parts = [first];
          let page = first;
          for (let n = 1; n < 3 && page.body.nextCursor; n++) {
            page = await readReview(server.base, role, 'search', q, 7, page.body.nextCursor);
            parts.push(page);
          }
          if (parts.some(({status, body}) => status !== 200 || body.count !== counts[i]))
            failures.push({role, pages: parts.map(({status, body}) => ({status, count: body.count, error: status !== 200 && body}))});
          if (parts.length > 1) {
            const keys = parts.flatMap(({body}) => body.items?.map(({key}) => key) ?? []);
            assert.equal(new Set(keys).size, keys.length, role);
          }
          const {result: count, statements: countSql} = await run('count');
          if (count.status !== 200 || count.body.count !== counts[i]) failures.push({role, count});
          if (role !== 'admin') continue;
          assert.ok(pageSql.length <= 30 && countSql.length <= 30, 'database statements per request');
          if (first.status !== 200 || count.status !== 200) {
            const estimated = await explain(pool, [...pageSql, ...countSql], false);
            probe.diagnostic(JSON.stringify(estimated.map(({plan}) => [...nodes(plan)]
              .filter(node => node['Relation Name'] || node['Index Name'])
              .map(node => [node['Node Type'], node['Relation Name'], node['Index Name']]))));
            continue;
          }
          const plans = await explain(pool, [...pageSql, ...countSql], true);
          assert.ok(plans.some(({statement}) => statement.sql.includes('__taskcup_cursor')), 'missing page plan');
          for (const {statement, plan} of plans) {
            const stage = statement.sql.includes('__taskcup_cursor') ? 'page' : 'count or projection';
            const visited = [...nodes(plan)].filter(node => node['Actual Loops'] !== 0);
            const scans = visited.filter(node => node['Node Type'] === 'Seq Scan' && hotTables.has(node['Relation Name'] ?? ''));
            if (scans.length) failures.push({stage, scans: scans.map(node => [node.Alias, node['Relation Name']])});
            const loop = visited.find(node => node['Node Type'] === 'Nested Loop' &&
              (node['Rows Removed by Join Filter'] ?? 0) * (node['Actual Loops'] ?? 0) > 200_000);
            if (loop) failures.push({stage, repeatedJoin: loop['Rows Removed by Join Filter']});
            if (q.includes(reviewKeys)) {
              const blocks = (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);
              if (blocks > 4_000) failures.push({stage, blocks});
            }
          }
        }
        assert.deepEqual(failures, []);
      });
    }
  }
});
