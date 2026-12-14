// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture} from './issues-fixture';
import {businessQueryScenarios} from './business-query-plan-cases';
import {businessQueryTables, seedBusinessQueryFields} from './business-query-perf-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {captureStatements, explain, isPageStatement, isSearchStatement, nodes, unboundedPageSorts} from './query-plan-inspection';

const key = 'APPROVALS';
const issueCount = 200_000;
const pageSize = 50;
const largeTables = ['issues', 'query_document_issue_rows', 'issue_categories', 'goal_issue_links',
  'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search'];
const tables = [...new Set([...largeTables, ...businessQueryTables, 'projects', 'users', 'project_members'])];
const dataset: TestDataset = {
  name: 'businessplans',
  sources: [__filename, require.resolve('./business-query-perf-fixture'), ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedBusinessQueryFields(pool, await seedPerfIssues(pool, key, issueCount, {analyze:false}));
  },
};

test('TQL category, goals and approval predicates use indexed, bounded pages before and after ANALYZE', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const {pool} = f.db;
  const project = await perfProject(pool, key);
  await pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [project.id, f.member.id]);
  const workloads = await businessQueryScenarios(pool, project.id);
  const capture = captureStatements(t);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool, mode, tables);
    for (const {field, broad, negative, empty} of workloads) {
      assert.ok(broad.count !== false && broad.count >= 50_000, field);
      for (const [where,count] of [[broad.expression,broad.count], [negative.expression,negative.count],
        [field+' IS EMPTY',empty]] as const) {
        const q = 'project = '+key+' AND '+where+' ORDER BY '+field;
        await t.test(mode+' '+where, async () => {
          const {result,statements} = await capture(() => f.request(f.member,
            '/query/search?'+new URLSearchParams({q,limit:String(pageSize)})));
          const body = await result.json() as {items?: {key:string}[]; count?:number; error?:{code:string}};
          assert.equal(result.status, 200, JSON.stringify(body.error));
          assert.equal(body.count, count);
          assert.equal(body.items?.length, pageSize);
          assert.ok(statements.length <= 30, 'bounded database statement count');
          const plans = await explain(pool, statements, true, isSearchStatement);
          const page = plans.find(({statement}) => isPageStatement(statement.sql));
          assert.ok(page);
          const reads = plans.flatMap(({plan}) => [...nodes(plan)]);
          const scans = reads.filter(node => node['Actual Loops'] && node['Node Type'] === 'Seq Scan' &&
            largeTables.includes(node['Relation Name'] ?? ''));
          assert.deepEqual(scans.map(node => node['Relation Name']), []);
          assert.ok([...nodes(page.plan)].some(node => node['Actual Loops'] && node['Index Name']));
          const fullSorts = unboundedPageSorts(page.plan,issueCount,pageSize);
          assert.deepEqual(fullSorts.map(node => node['Sort Key']), []);
        });
      }
    }
  }
});
