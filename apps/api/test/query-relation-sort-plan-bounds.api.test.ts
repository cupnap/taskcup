// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import {createTestServer} from './harness';
import {seedPool} from './perf-datasets';
import {analyzePerfTables} from './perf-stats';
import {captureStatements, explain, isPageStatement, isSearchStatement, nodes, sharedBlocks} from './query-plan-inspection';
import {queryReviewDataset, reviewRoles} from './query-review-dataset';
import {reviewRequest} from './query-review-workload';
import {tableNames} from './query-registry-perf-fixture';

const relationCases = [
  ['sprint name', 'project = FLEET AND sprint = "Рейсы октября" ORDER BY parent, sprint', [49_025, 0, 49_025], 87_000],
  ['closed sprints', 'project = FLEET AND sprint IN closedSprints() ORDER BY parent, sprint', [147_074, 98_049, 147_074], 129_000],
  ['other version field', 'project = FLEET AND affectedVersion = "Отгрузка 4.0" ORDER BY parent, fixVersion', [49_025, 0, 49_025], 100_000],
  ['custom version field', 'project = FLEET AND "Затронутые сборки" = "Отгрузка 4.0" ORDER BY parent, affectedVersion DESC',
    [49_025, 0, 49_025], 94_000],
] as const;
const catalogueCases = [
  ['priority', 'project IN (FLEET, NORTH) ORDER BY priority DESC, due', 'issue_priorities'],
  ['status', 'project IN (FLEET, NORTH) ORDER BY status, due', 'issue_statuses'],
  ['type', 'project IN (FLEET, NORTH) ORDER BY type DESC, due', 'issue_types'],
  ['status category', 'project IN (FLEET, NORTH) ORDER BY statusCategory, due', 'issue_statuses'],
  ['second sort key', 'project IN (FLEET, NORTH) ORDER BY due, priority', 'issue_priorities'],
  ['without project', 'ORDER BY priority, due', 'issue_priorities'],
  ['with label', 'labels = "склад" ORDER BY priority, due', 'issue_priorities'],
] as const;

const hotTables = new Set(['issues', 'query_document_issue_rows', 'board_sprint_history', 'release_issue_versions']);
// First-page keys captured on the previous release with the same deterministic issues.
const referenceKeys = new Map([
  ['sprint name:admin', [16733, 117989, 159017, 164625, 87081, 2897, 40693]],
  ['closed sprints:viewer', [1346, 1250, 1490, 1154, 818, 1202, 1538]],
  ['custom version field:admin', [77049, 38089, 24585, 108517, 94561, 170709, 32577]],
  ['priority:admin', [142204, 111874, 129154, 195304, 153724, 135814, 22324]],
]);

test('bounds relation and catalogue sorts with stale and fresh statistics', async t => {
  const server = await createTestServer(undefined, queryReviewDataset);
  t.after(() => server.close());
  const pool = seedPool();
  t.after(() => pool.end());
  const capture = captureStatements(t);
  const stalePages = new Map<string, unknown>();
  const cases = [
    ...relationCases.map(([name, q, counts, budget]) => ({name, q, counts, budget, table: undefined})),
    // The previous release used 42–44k buffers for these pages, including the issue heap.
    ...catalogueCases.map(([name, q, table]) => ({name, q, counts: undefined, budget: 45_000, table})),
  ];
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(pool, mode, tableNames);
    for (const {name, q, counts, budget, table} of cases) {
      for (const [index, role] of reviewRoles.entries()) {
        await t.test(`${mode} ${role} ${name}`, async probe => {
          const run = () => reviewRequest(server.base, role, 'search', q, 7);
          const {result, statements} = await capture(run, !!table);
          assert.equal(result.status, 200, JSON.stringify(result.body.error));
          assert.ok(statements.length <= 30, 'bounded SQL commands per page');
          const plans = await explain(pool, statements, true, isSearchStatement);
          const page = plans.find(({statement}) => isPageStatement(statement.sql));
          assert.ok(page);
          const blocks = plans.reduce((sum, {plan}) => sum + sharedBlocks(plan), 0);
          const scans = [...nodes(page.plan)].filter(node => node['Actual Loops']);
          const catalogueLoops = table ? scans.filter(node => node['Relation Name'] === table)
            .map(node => node['Actual Loops']) : [];
          probe.diagnostic(JSON.stringify({blocks, budget, catalogueLoops}));
          if (blocks > budget) probe.diagnostic(JSON.stringify(scans.filter(node => sharedBlocks(node) >= 1_000 &&
            (node['Relation Name'] || node['Index Name'])).map(node => [
            node['Node Type'], node['Relation Name'], node['Index Name'], sharedBlocks(node),
          ])));
          if (table) assert.deepEqual(catalogueLoops, [1], 'catalogue read once per page query');
          assert.ok(blocks <= budget, 'page exceeds buffer budget');
          const {status, body} = table ? await run() : result;
          assert.equal(status, 200, JSON.stringify(body.error));
          assert.ok(body.items && body.count !== undefined);
          if (counts) assert.equal(body.count, counts[index]);
          assert.equal(body.items.length, Math.min(7, body.count));
          const key = name + ':' + role;
          const reference = referenceKeys.get(key);
          if (reference) assert.deepEqual(body.items.map(item => item.key), reference.map(number => 'FLEET-' + number));
          if (body.count) assert.ok(scans.some(node => node['Index Name'] &&
            (/^(issues|query_compact)_/.test(node['Index Name']) ||
              node['Index Name'] === 'workflow_issue_status_move' && /\bproject_id\s*=/.test(node['Index Cond'] ?? ''))),
          'page uses an issue index or a project range of the workflow index');
          assert.deepEqual(scans.filter(node => node['Node Type'] === 'Seq Scan' && hotTables.has(node['Relation Name'] ?? '')), []);
          const finalSort = [...nodes(page.plan, true)].find(node => node['Sort Method'] === 'top-N heapsort');
          if (body.count > 1024) {
            const input = finalSort?.Plans?.[0]?.['Actual Rows'];
            assert.ok(input !== undefined && input < body.count, 'final sort receives bounded pages');
          }
          assert.equal(Boolean(body.nextCursor), body.count > 7);
          const next = body.nextCursor ? await reviewRequest(server.base, role, 'search', q, 7, body.nextCursor) : undefined;
          if (next) {
            assert.deepEqual([next.status, next.body.count], [200, body.count]);
            assert.ok(next.body.items?.every(item => !body.items!.some(first => first.id === item.id)));
          }
          const fingerprint = [body.count, body.items, next?.body.items];
          if (mode === 'stale') stalePages.set(key, fingerprint);
          else if (stalePages.has(key)) assert.deepEqual(fingerprint, stalePages.get(key), 'results across statistics modes');
        });
      }
    }
  }
});
