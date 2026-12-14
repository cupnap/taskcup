// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import {createTestServer} from './harness';
import {analyzePerfTables} from './perf-stats';
import {captureStatements, explain, isPageStatement, isSearchStatement, nodes, sharedBlocks, type PlanNode} from './query-plan-inspection';
import {queryReviewDataset, reviewKeys} from './query-review-dataset';
import {readReview, retryReviewTimeout, reviewRequest} from './query-review-workload';
import {tableNames} from './query-registry-perf-fixture';

const cases = [
  ['sprint order', 'admin', 'project = FLEET AND sprint = "Рейсы октября" ORDER BY sprint', 49_025, [[11_489, 308_117], [11_203, 11_178]]],
  ['project text', 'admin', 'project = FLEET AND globalText ~ "диспетчерская"', 49_025, [[8_947, 8_944], [8_919, 8_919]]],
  ['worklog author', 'admin', 'project = FLEET AND worklogAuthor = "Инспектор Накладных" ORDER BY worklogAuthor', 49_025, [[12_769, 9_579], [12_373, 9_183]]],
  ['keyed substring', 'admin', reviewKeys + ' AND (simpleText ~ "Смена" OR (key = FLEET-3 AND NOT labels = доставка)) ORDER BY due ASC NULLS FIRST, key DESC',
    6, [[17_790, 17_786], [17_790, 17_786]]],
  // Captured on the previous release with this fixture and replay order, including the
  // cold permission catalogue reads at the first access by the related actor.
  ['related project', 'related', 'project = VAULT ORDER BY created DESC', 533, [[832, 737], [843, 701]]],
  ['version exclusion', 'admin', 'project = FLEET AND affectedVersion != "Отгрузка 4.1" ORDER BY affectedVersion DESC', 49_025, [[27_782, 313_490], [16_881, 13_342]]],
  ['version and sprint sets', 'admin', 'project IN (FLEET, NORTH, SOUTH) AND (affectedVersion IN releasedVersions() OR sprint IN closedSprints()) ORDER BY affectedVersion DESC, sprint, created DESC', 147_074, [[56_774, 112_936], [54_910, 51_425]]],
] as const;

test('bounds the executed search and count plans', async t => {
  const server = await createTestServer(undefined, queryReviewDataset);
  t.after(() => server.close());
  const {pool} = server.db;
  const capture = captureStatements(t);
  for (const [phase, mode] of (['stale', 'fresh'] as const).entries()) {
    await analyzePerfTables(pool, mode, tableNames);
    for (const [name, role, q, count, baseline] of cases) {
      await t.test(mode + ' ' + name, async probe => {
        const run = async (endpoint: 'count' | 'search') => (await retryReviewTimeout(
          () => capture(() => reviewRequest(server.base, role, endpoint, q, 31)), ({result}) => result)).last;
        const search = await run('search');
        const total = await run('count');
        assert.deepEqual([search.result.status, search.result.body.count, total.result.status, total.result.body.count],
          [200, count, 200, count]);
        const pagePlans = await explain(pool, search.statements, true, isSearchStatement);
        const countPlans = await explain(pool, total.statements, true, isSearchStatement);
        const page = pagePlans.find(({statement}) => isPageStatement(statement.sql));
        assert.ok(page);
        const blocks = [pagePlans, countPlans].map(plans => plans.reduce((sum, {plan}) => sum + sharedBlocks(plan), 0));
        const sortedRows = (node: PlanNode) =>
          (node.Plans?.[0]?.['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0);
        const groupingSorts = [...nodes(page.plan)].filter(node =>
          ['Sort', 'Incremental Sort'].includes(node['Node Type']) && node['Sort Key']?.some(key => /number.*\/\s*1024/.test(key)));
        const membershipSorts = countPlans.flatMap(({plan}) => [...nodes(plan)]).filter(node =>
          ['Sort', 'Incremental Sort'].includes(node['Node Type']) &&
          node['Sort Key']?.some(key => key.includes('position') || /\bm(?:_\d+)?\.issue_id\b/.test(key)));
        const temp = [...pagePlans, ...countPlans].reduce((sum, {plan}) =>
          sum + (plan['Temp Read Blocks'] ?? 0) + (plan['Temp Written Blocks'] ?? 0), 0);
        probe.diagnostic(JSON.stringify({blocks, baseline: baseline[phase], grouped: groupingSorts.map(sortedRows),
          memberships: membershipSorts.map(sortedRows), temp}));
        const failures = [];
        if (baseline[phase]!.some((reference, index) => blocks[index]! > reference * (name.startsWith('version') ? 1 : 1.2)))
          failures.push('buffer budget');
        if (name.startsWith('version') && temp) failures.push('version plan spills to temporary buffers');
        if (name === 'related project') {
          if (pagePlans.length !== 1) failures.push('page and total must use one bounded issue scan');
          for (const {plan} of [...pagePlans, ...countPlans]) {
            const importCheck = [...nodes(plan)].find(node => node['Relation Name'] === 'site_export_project_import_workspace');
            if (importCheck?.['Parent Relationship'] !== 'InitPlan' || importCheck['Actual Loops'] !== 1)
              failures.push('check the known project for pending imports before scanning issue rows');
          }
        }
        if (name === 'sprint order' && [...nodes(page.plan)].some(node => node['Relation Name'] === 'board_sprints' && (node['Actual Loops'] ?? 0) > 1))
          failures.push('sprint catalogue re-read per history row');
        if (name === 'project text') {
          for (const {plan} of [...pagePlans, ...countPlans]) {
            const executed = [...nodes(plan)].filter(node => node['Actual Loops']);
            if (!executed.some(node => node['Index Name'] === 'query_documents_terms'))
              failures.push('text hits bypass the terms index');
            if (!executed.some(node => node['Index Name'] === 'query_compact_project_brin' && node['Index Cond']?.includes('project_id')))
              failures.push('dense text hits read the compact heap across projects');
          }
        }
        if (name === 'worklog author') {
          if (pagePlans.length !== 1) failures.push('page and total reread the same matches');
          if (countPlans.some(({plan}) => [...nodes(plan)].some(node => node['Sort Key']?.some(key => key.includes('started_at')))))
            failures.push('count sorts worklogs');
        }
        if (name === 'keyed substring') {
          for (const {plan} of [...pagePlans, ...countPlans]) {
            const scans = [...nodes(plan)].filter(node => node['Relation Name'] === 'query_issue_substrings' && node['Actual Loops']);
            if (!scans.length || scans.some(node => !node['Index Cond']?.includes('issue_id') ||
                ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0) > 25))
              failures.push('substring visits issues outside the key selection');
          }
        }
        if (name.startsWith('version') && [...nodes(page.plan)].some(node => node['Sort Method'] === 'top-N heapsort' &&
          node.Plans?.some(child => (child['Actual Rows'] ?? 0) >= count)))
          failures.push('final sort reads all matches');
        if (name.startsWith('version') && groupingSorts.some(node => sortedRows(node) >= count))
          failures.push('partition grouping sorts the entire match set');
        if (name === 'version exclusion' && membershipSorts.some(node => sortedRows(node) >= count))
          failures.push('independent count sorts version memberships');
        if (name.startsWith('version') && [...nodes(page.plan)].some(node => node['Relation Name'] === 'release_issue_versions' &&
          node['Node Type'] === 'Seq Scan' && node['Actual Loops'] !== 0))
          failures.push('sequential scan of version memberships');
        assert.deepEqual(failures, []);
      });
    }
  }
  await t.test('an imported issue above the project counter remains in the exact total and page', async () => {
    await pool.query(`UPDATE issues SET number=1000000000,created_at='2026-11-25T10:00:00Z'
      WHERE project_id=(SELECT id FROM projects WHERE key='VAULT') AND number=1`);
    const q = 'project = VAULT ORDER BY created DESC';
    const page = await readReview(server.base, 'related', 'search', q, 31);
    const total = await readReview(server.base, 'related', 'count', q, 31);
    assert.deepEqual([page.status, page.body.items?.[0]?.key, page.body.count, total.status, total.body.count],
      [200, 'VAULT-1000000000', 533, 200, 533]);
  });
});
