import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture} from './issues-fixture';
import {crossProjectQueryDataset, planTables} from './query-plan-dataset';
import {captureStatements, explain, isPageStatement, isSearchStatement, nodes, sharedBlocks} from './query-plan-inspection';
import {analyzePerfTables} from './perf-stats';

const calendarQuery = 'created >= startOfWeek("-30w") ORDER BY created DESC';
const cases = [
  calendarQuery,
  'project IN (NORTH, SOUTH) AND labels = склад ORDER BY rank',
  'project = PORT AND status = "В работе" ORDER BY created DESC',
  'project IN (NORTH, SOUTH) AND priority IN ("Средний", "Высокий") ORDER BY priority',
  'project IN (NORTH, SOUTH) AND type IN ("Задача", "Подзадача") ORDER BY created DESC',
  'project IN (NORTH, SOUTH) AND type NOT IN ("Эпик", "Подзадача") ORDER BY created DESC',
  'project IN (NORTH, SOUTH) AND created > "2000-01-01" ORDER BY created DESC',
  'globalText ~ "крупногабаритных" ORDER BY created DESC',
  'globalText ~ "крупногабаритных" ORDER BY rank',
  'project = NORTH AND summary ~ "крупногабаритных" ORDER BY created DESC',
  'project = NORTH AND text !~ "крупногабаритных" ORDER BY created DESC',
  'project = NORTH AND summary ~ "крупногабаритных" AND status = "В работе" ORDER BY created DESC',
  'project IN (NORTH, SOUTH) ORDER BY parent, due',
];

test('differential TQL shared buffers and scan shape on 200,000 heterogeneous issues', async t => {
  const f = await issueFixture(t, undefined, crossProjectQueryDataset);
  const {pool} = f.db;
  await pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key IN ('NORTH','SOUTH','PORT')", [f.viewer.id]);
  const capture = captureStatements(t);
  const failures: string[] = [];
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(pool, mode, planTables);
    for (const q of cases) {
      try {
        const {result, statements} = await capture(() =>
          f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'})), true);
        const body = await result.json() as {error?: unknown};
        assert.equal(result.status, 200, JSON.stringify(body.error));
        const total = await capture(() => f.request(f.viewer, '/query/count?' + new URLSearchParams({q})), true);
        assert.equal(total.result.status, 200, await total.result.text());
        const plans = [...await explain(pool, statements, true, isSearchStatement),
          ...await explain(pool, total.statements, true, isSearchStatement)];
        const page = plans.find(({statement}) => isPageStatement(statement.sql));
        assert.ok(page);
        t.diagnostic('PLAN ' + JSON.stringify({mode, q, commands: statements.length, plans: plans.map(({statement, plan}) => ({
          page: isPageStatement(statement.sql), blocks: sharedBlocks(plan), rows: plan['Actual Rows'],
          scans: [...nodes(plan)].filter(node => node['Actual Loops'] && node['Relation Name'] && planTables.includes(node['Relation Name'] as typeof planTables[number]))
            .map(node => [node['Node Type'], node['Relation Name'], node['Index Name'], node['Actual Rows'], node['Actual Loops']]),
          sort: [...nodes(plan)].filter(node => node['Sort Key'] && node['Actual Loops']).map(node => node.Plans?.[0]?.['Actual Rows']),
        }))}));
        if (q === calendarQuery) {
          const scans = [...nodes(page.plan)].filter(node => node['Relation Name'] === 'issues' && node.Alias === 'i');
          assert.ok(sharedBlocks(page.plan) < 1500, mode + ' page read ' + sharedBlocks(page.plan) + ' shared buffers');
          assert.ok(scans.some(node => node['Index Name'] === 'query_issues_created' &&
            node['Index Cond']?.includes('project_id') && node['Index Cond']?.includes('created_at')));
          assert.ok(!scans.some(node => node['Node Type'] === 'Seq Scan'));
          assert.ok([...nodes(page.plan)].filter(node => node['Sort Key'] && node['Actual Loops'])
            .every(node => (node.Plans?.[0]?.['Actual Rows'] ?? Infinity) <= 204));
        }
      } catch (error) {
        failures.push(mode + ' ' + q + ': ' + String(error));
      }
    }
  }
  assert.deepEqual(failures, []);
});
