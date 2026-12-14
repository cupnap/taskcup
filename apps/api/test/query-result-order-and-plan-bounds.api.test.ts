// @dataset-cache
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {AccessService} from '../src/core';
import {createTestServer} from './harness';
import {seedPool} from './perf-datasets';
import {analyzePerfTables} from './perf-stats';
import {captureStatements, explain, isSearchStatement, nodes, sharedBlocks} from './query-plan-inspection';
import {queryReviewDataset, reviewCookie, reviewRoles} from './query-review-dataset';
import {readReview, retryReviewTimeout, reviewCases, reviewExpected, reviewRequest, type ReviewExpected} from './query-review-workload';
import {tableNames} from './query-registry-perf-fixture';

const collision = [
  ['project != "NORTH" ORDER BY created DESC', [200_549, 150_724, 196_631]],
  ['NOT (project = "NORTH") ORDER BY key ASC', [200_549, 150_724, 196_631]],
  ['project NOT IN ("NORTH", "OLD") ORDER BY due DESC', [200_429, 150_604, 196_631]],
  ['project = "NORTH" ORDER BY key ASC', [5_883, 5_883, 0]],
] as const;
const cases = [
  ['sets-order', 'project IN (FLEET, NORTH, SOUTH) AND (sprint IN closedSprints() OR affectedVersion IN releasedVersions()) ORDER BY sprint DESC, affectedVersion, created DESC', [147_074, 98_049, 147_074]],
  ['not-version', 'NOT (project = FLEET AND NOT (affectedVersion != "Отгрузка 4.1" AND sprint = "Рейсы октября")) ORDER BY affectedVersion DESC, key', [59_359, 9_534, 49_558]],
  ['and-sprints', 'project = FLEET AND sprint = "Рейсы октября" AND sprint IN closedSprints() ORDER BY sprint, created DESC', [49_025, 0, 49_025]],
  ['parent-worklog', 'project = FLEET AND parent IN (FLEET-4, FLEET-8) AND worklogDate >= "2025-10-06" ORDER BY parent DESC, worklogAuthor', [143_153, 94_128, 143_153]],
  ['status total', 'project = FLEET AND status IN ("В работе", "Готово") ORDER BY status DESC', [130_733, 98_049, 130_733]],
  ['priority total', 'project IN (FLEET, NORTH, SOUTH) AND priority IN ("Средний", "Высокий") ORDER BY priority ASC', [82_205, 62_595, 78_440]],
  ['worklog order', 'project = FLEET AND worklogAuthor = "Инспектор Накладных" ORDER BY worklogAuthor', [49_025, 0, 49_025]],
  ['full text order', 'project = FLEET AND globalText ~ "диспетчерская"', [49_025, 0, 49_025]],
  ['sprint order', 'project = FLEET AND sprint = "Рейсы октября" ORDER BY sprint', [49_025, 0, 49_025]],
  ['custom field order', 'project = FLEET AND "Класс отправки" = "Альфа" ORDER BY "Класс отправки" ASC', [65_366, 49_025, 65_366]],
  ['due order', 'due > "2000-01-01" ORDER BY due DESC', [165_144, 125_284, 157_306]],
  ['linked candidates', 'project = FLEET AND key IN linkedIssues("FLEET-2", "blocks") ORDER BY key', [0, 0, 0]],
] as const;
const negative = [
  ['labels != "доставка" AND labels != "склад"', undefined],
  ['labels NOT IN ("доставка", "склад")', [[47_199, 130_343], [45_900, 45_900]]],
  ['simpleText !~ " · "', [[82_177, 82_177], [80_878, 80_878]]],
  ['project = FLEET AND labels != "доставка" AND labels != "склад"', [[45_908, 127_346], [45_901, 44_406]]],
  ['project = FLEET AND labels NOT IN ("доставка", "склад")', [[45_908, 127_346], [45_901, 44_406]]],
  ['project = FLEET AND simpleText !~ " · "', [[80_445, 162_324], [79_384, 79_384]]],
] as const;

const budgets = new Map([
  ['status total', 48_000], ['priority total', 48_000], ['due order', 50_000],
  ['worklog order', 17_000], ['linked candidates', 4_000],
]);
const boundedOrder = new Set(['worklog order', 'full text order', 'sprint order']);
const pageStatement = (sql: string) => sql.includes('__taskcup_cursor');
const countStatement = (sql: string) => /SELECT count\(\*\)::int AS count\b/.test(sql);
const hotTables = new Set(['issues', 'query_document_issue_rows', 'query_documents', 'worklog_entries',
  'query_issue_substrings', 'board_sprint_history', 'release_issue_versions']);

test('preserves results, cursor order and bounded TQL plans in both statistics modes', async t => {
  const server = await createTestServer(undefined, queryReviewDataset);
  const setup = seedPool();
  t.after(async () => {
    await setup.end();
    await server.close();
  });
  const {pool} = server.db;
  const capture = captureStatements(t);
  await pool.query("UPDATE projects SET name='NORTH' WHERE key='SOUTH'");
  const stalePages = new Map<string, unknown>();
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(setup, mode, tableNames);
    for (const [name, q, counts] of [...cases, ...collision.map(([q, counts]) => [q, q, counts] as const)]) {
      await t.test(mode + ' ' + name, async probe => {
        const failures = [];
        for (const [index, role] of reviewRoles.entries()) {
          const count = counts[index];
          const run = async (endpoint: 'count' | 'search') => (await retryReviewTimeout(
            () => capture(() => reviewRequest(server.base, role, endpoint, q, 31)), ({result}) => result)).last;
          const {result: first, statements} = await run('search');
          const {result: total, statements: totalSql} = await run('count');
          const pages = [first];
          let page = first;
          for (let n = 1; n < 3 && page.body.nextCursor; n++) {
            page = await readReview(server.base, role, 'search', q, 31, page.body.nextCursor);
            pages.push(page);
          }
          if (pages.length !== (count ? 3 : 1) || pages.some(({status, body}) => status !== 200 || body.count !== count) ||
            total.status !== 200 || total.body.count !== count) {
            failures.push({role, expected: count, pages: pages.map(({status, body}) => [status, body.count, body.error]), total});
            continue;
          }
          const keys = pages.flatMap(({body}) => body.items?.map(({key}) => key) ?? []);
          assert.equal(new Set(keys).size, Math.min(93, count!), role);
          const fingerprint = pages.map(({body}) => [body.items, Boolean(body.nextCursor)]);
          if (mode === 'stale') stalePages.set(name + role, fingerprint);
          else assert.deepEqual(fingerprint, stalePages.get(name + role), role + ' ordered pages');
          if (name.startsWith('project !=') && role === 'viewer') assert.equal(keys[0], 'SOUTH-3600');
          assert.ok(statements.length <= 30 && totalSql.length <= 30, 'bounded SQL commands per response');
          const budget = budgets.get(name);
          const checkBlocks = budget && (name === 'worklog order' ? role === 'admin' : role === 'viewer');
          if (!checkBlocks && !(boundedOrder.has(name) && role === 'admin')) continue;
          const plans = await explain(pool, statements, true);
          const pagePlan = plans.find(({statement}) => pageStatement(statement.sql));
          assert.ok(pagePlan, 'missing page SQL');
          const reads = plans.filter(({statement}) => pageStatement(statement.sql) || countStatement(statement.sql));
          const blocks = reads.reduce((sum, {plan}) => sum + (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0), 0);
          if (checkBlocks) probe.diagnostic(JSON.stringify({role, blocks, budget}));
          if (checkBlocks && blocks > budget) failures.push({role, blocks, budget});
          const standalone = await explain(pool, totalSql, true);
          const visited = [...reads, ...standalone].flatMap(({plan}) => [...nodes(plan)])
            .filter(node => node['Actual Loops'] !== 0);
          const scans = visited.filter(node => node['Node Type'] === 'Seq Scan' && hotTables.has(node['Relation Name'] ?? ''));
          if (scans.length) failures.push({role, scans: scans.map(node => node['Relation Name'])});
          const finalSort = [...nodes(pagePlan.plan, true)].find(node => node['Sort Method'] === 'top-N heapsort');
          if (boundedOrder.has(name) && finalSort?.Plans?.some(child => (child['Actual Rows'] ?? 0) >= count!))
            failures.push({role, sortInput: finalSort.Plans.map(child => child['Actual Rows'])});
          if (name === 'sprint order') {
            const historyOrder = visited.filter(node => node['Sort Key']?.some(key => key.includes('h.issue_id')));
            if (historyOrder.some(node => node.Plans?.some(child => (child['Actual Rows'] ?? 0) > count! * 2)))
              failures.push({role, unboundedSprintHistory: true});
          }
        }
        assert.deepEqual(failures, []);
      });
    }
  }
});

test('empty negative TQL filters do not exhaust the order index', async t => {
  const server = await createTestServer(undefined, queryReviewDataset);
  const setup = seedPool();
  t.after(async () => {
    await setup.end();
    await server.close();
  });
  const {pool} = server.db;
  await setup.query("UPDATE issues SET labels=ARRAY['склад'] WHERE cardinality(labels)=0");
  const {rows: [heap]} = await setup.query<{blocks:number}>(`SELECT
    (pg_relation_size('issues') / current_setting('block_size')::int)::int AS blocks`);
  const capture = captureStatements(t);
  const access = server.app.get(AccessService);
  const actor = await access.authenticate(reviewCookie('admin'), false);
  assert.ok(actor);
  const scope = access.visibleIssues(actor);
  async function labelExclusionBaseline(endpoint: 'search' | 'count') {
    // Replay the earlier data statements on the current snapshot. The issues
    // heap and the visibility catalogues can occupy different numbers of pages.
    const values = [...scope.values, 'доставка', 'склад'];
    const withScope = 'WITH visible AS NOT MATERIALIZED (' + scope.sql + ') ';
    const matching = ` FROM visible i LEFT JOIN projects p ON p.id=i.project_id
      WHERE NOT (i.labels @> ARRAY[$${values.length - 1}]::text[])
        AND NOT (i.labels @> ARRAY[$${values.length}]::text[])`;
    const order = ' ORDER BY q.sort0 DESC NULLS LAST,q.id DESC NULLS FIRST';
    const search = endpoint === 'search';
    const sql = search ? `SELECT q.*,ARRAY[q.sort0::text,q.id::text] AS __taskcup_cursor
      FROM (SELECT q.* FROM (${withScope}
        SELECT count(*) OVER ()::int AS matched,i.id,i.created_at AS sort0${matching}) q
      ${order} LIMIT $${values.push(32)}) q${order}` : withScope + 'SELECT count(*)::int AS count' + matching;
    const plans = await explain(pool, [
      {sql: "SET LOCAL work_mem='32MB'", values: []},
      // Migration 4268 added a partial BRIN that can skip archived ranges on
      // stale statistics. Compare the required full-heap pass to a heap plan.
      {sql: search ? 'SET LOCAL enable_nestloop=off; SET LOCAL enable_indexscan=off; SET LOCAL enable_mergejoin=off'
        : 'SET LOCAL enable_bitmapscan=off', values: []},
      {sql, values},
    ], true, isSearchStatement);
    assert.equal(plans.length, 1);
    return sharedBlocks(plans[0]!.plan);
  }
  for (const [phase, mode] of (['stale', 'fresh'] as const).entries()) {
    await analyzePerfTables(setup, mode, tableNames);
    for (const [where, reference] of negative) {
      const q = where + ' ORDER BY created DESC';
      await t.test(mode + ' ' + q, async probe => {
        for (const [index, endpoint] of (['search', 'count'] as const).entries()) {
          const {last: {result, statements}} = await retryReviewTimeout(
            () => capture(() => reviewRequest(server.base, 'admin', endpoint, q, 31)), captured => captured.result);
          assert.deepEqual([result.status, result.body.count], [200, 0]);
          if (endpoint === 'search') assert.deepEqual(result.body.items, []);
          const plans = await explain(pool, statements, true, isSearchStatement);
          assert.ok(plans.length);
          const blocks = plans.reduce((sum, {plan}) => sum + sharedBlocks(plan), 0);
          // The fresh base count of simpleText timed out under EXPLAIN. Use
          // the successful empty page, which applies the same text predicate.
          // Catalogue pages read while planning move the baseline by a few blocks.
          const budget = reference ? reference[phase]![index]! * 1.2 : await labelExclusionBaseline(endpoint) * 1.01;
          probe.diagnostic(JSON.stringify({endpoint, blocks, budget}));
          assert.ok(blocks <= budget, 'empty exclusion exceeds buffer budget');
          if (!reference) {
            assert.ok(blocks <= heap!.blocks, 'empty label complement reads at most the issue heap size');
            assert.equal(plans.length, 1, 'empty label complement uses one issue pass');
            const issueScans = [...nodes(plans[0]!.plan)].filter(node =>
              node['Relation Name'] === 'issues' && node['Actual Loops']);
            assert.equal(issueScans.length, 1);
            assert.equal(issueScans[0]?.['Node Type'], 'Seq Scan', 'global label complement streams the heap once');
            assert.equal(issueScans[0]?.['Actual Loops'], 1);
            const scanned = (issueScans[0]?.['Actual Rows'] ?? 0) + (issueScans[0]?.['Rows Removed by Filter'] ?? 0);
            assert.ok(scanned <= 210_520, 'label complement visits each issue at most once');
            probe.diagnostic(JSON.stringify({endpoint, scanned}));
          }
          // Exclusions cannot narrow the instance. Like the base, read every
          // visible issue once instead of first resolving the readable
          // projects for a project index range over nearly the same rows.
          if (!where.includes('project'))
            assert.deepEqual(plans.flatMap(({plan}) => [...nodes(plan)])
              .flatMap(node => node['Index Cond'] ?? node['Recheck Cond'] ?? [])
              .filter(condition => condition.includes('project_id = ANY')), [], 'readable project range');
        }
      });
    }
  }
});

test('all additional queries retain the baseline statuses, pages and totals', async t => {
  type Edge = [name: string, query: string, outcomes: Record<'stale' | 'fresh', ReviewExpected[][]>];
  // Captured from the previous release on the same deterministic fixture at the normal deadline.
  const cases = JSON.parse(readFileSync(join(__dirname, 'fixtures/query-review-edge.json'), 'utf8')) as Edge[];
  const server = await createTestServer(undefined, queryReviewDataset);
  const setup = seedPool();
  t.after(async () => {
    await setup.end();
    await server.close();
  });
  const {pool} = server.db;
  await pool.query("UPDATE projects SET name='NORTH' WHERE key='SOUTH'");
  await setup.query(`INSERT INTO query_issue_views(user_id,issue_id,viewed_at)
    SELECT u.id,i.id,'2025-10-10T12:00Z' FROM users u CROSS JOIN issues i
    WHERE u.email='admin@query-review.example.test'
      AND i.project_id=(SELECT id FROM projects WHERE key='FLEET') AND i.number<=50000 ON CONFLICT DO NOTHING`);
  const {resolve, projectKeys} = await reviewCases(pool);
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(setup, mode, tableNames);
    for (const [name, input, outcomes] of cases) {
      await t.test(mode + ' ' + name, async () => {
        const q = resolve(input);
        const failures = [];
        for (const [index, role] of reviewRoles.entries()) {
          const expected = outcomes[mode][index]!;
          let cursor: string | null | undefined;
          for (const [index, value] of expected.slice(0, -1).entries()) {
            if (index && !cursor) {
              failures.push({role, page: index + 1, missingCursor: true});
              break;
            }
            const result = await readReview(server.base, role, 'search', q, 31, cursor);
            const actual = reviewExpected(result, projectKeys);
            if (value !== actual && !(value === -422 && result.status === 200))
              failures.push({role, page: index + 1, expected: value, actual});
            cursor = result.body.nextCursor;
          }
          const count = await readReview(server.base, role, 'count', q, 31);
          const actual = reviewExpected(count, projectKeys);
          if (expected.at(-1) !== actual && !(expected.at(-1) === -422 && count.status === 200))
            failures.push({role, expected: expected.at(-1), count: actual});
        }
        assert.deepEqual(failures, []);
      });
    }
  }
});
