import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {test} from 'node:test';
import type {Page, Plan, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {analyzedPlan, captureQueries, planNodes, type PlanNode} from './query-plans';

const tables = ['issues','issue_links','projects','project_members','permission_rules','issue_statuses'];
const keys = Array.from({length:50},(_,i) => 'QUAY' + (100+i));
const sizes = [50_000,50_000,...Array<number>(40).fill(2080),...Array<number>(8).fill(2100)];
const pageDataset:TestDataset = {
  name:'planitempage',
  sources:[__filename,resolve(__dirname,'../src/seed-perf.ts'),resolve(__dirname,'perf-stats.ts')],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    for (const [i,key] of keys.entries()) {
      const {id} = await seedPerfIssues(pool,key,sizes[i],{analyze:false});
      await pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
        SELECT source.id,edge.target,'blocks' FROM (
          SELECT id,number,lead(id) OVER sorted AS following,lead(id,2) OVER sorted AS second
          FROM issues WHERE project_id=$1 WINDOW sorted AS (ORDER BY number)
        ) source CROSS JOIN LATERAL (VALUES (source.following),(CASE WHEN source.number%7=0 THEN source.second END)) edge(target)
        WHERE edge.target IS NOT NULL`,[id]);
    }
  },
};

test('plan item pages seek across 50 nonempty projects and 200000 issues for each audience',async t => {
  const f = await issueFixture(t,undefined,pageDataset);
  const pool = f.db.pool;
  const {rows:projects} = await pool.query<{id:string;key:string}>('SELECT id,key FROM projects WHERE key=ANY($1) ORDER BY id',[keys]);
  const ids = projects.map(({id}) => id);
  await pool.query(`INSERT INTO project_members SELECT id,$2::uuid,'admin' FROM unnest($1::uuid[]) id
    UNION ALL SELECT id,viewer,'viewer' FROM unnest($1::uuid[]) id CROSS JOIN unnest($3::uuid[]) viewer`,
    [ids,f.admin.id,[f.viewer.id,f.member.id]]);
  // One hundred assignments and reports per project, with distinct issue numbers for the two grants.
  for (const id of ids) await pool.query(`UPDATE issues SET
    author_id=CASE WHEN number%20=0 THEN $1 ELSE author_id END,
    assignee_id=CASE WHEN number%20=1 THEN $1 ELSE assignee_id END
    WHERE project_id=$2 AND number BETWEEN 1 AND 2000 AND number%20 IN (0,1)`,[f.viewer.id,id]);
  assert.deepEqual((await pool.query(`SELECT count(*)::int AS all,count(*) FILTER (WHERE author_id=$2)::int AS own,
    count(*) FILTER (WHERE assignee_id=$2)::int AS assigned FROM issues WHERE project_id=ANY($1)`,[ids,f.viewer.id])).rows,
    [{all:200000,own:5000,assigned:5000}]);
  // The same number of personal issues can all belong to two sources, leaving
  // forty-eight nonempty projects with no matches for this reader.
  const large = projects.filter(({key}) => keys.indexOf(key)<2);
  for (const {id} of large) {
    for (let first=1; first<=50_000; first+=5000) await pool.query(`UPDATE issues SET
      author_id=CASE WHEN number%20=2 THEN $1 ELSE author_id END,
      assignee_id=CASE WHEN number%20=3 THEN $1 ELSE assignee_id END
      WHERE project_id=$2 AND number BETWEEN $3 AND $4 AND number%20 IN (2,3)`,[f.member.id,id,first,first+4999]);
  }
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Погрузка на пятидесяти причалах',access:'authenticated',sources:ids.map(id => ({kind:'project',id})),
  }),201);
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,statistics,tables);
    for (const [label,role,actor,firstProject,firstNumber,step] of [
      ['reader','reader',f.viewer,projects[0]!,1,1],
      ['spread author','author',f.viewer,projects[0]!,20,20],
      ['spread assignee','assignee',f.viewer,projects[0]!,1,20],
      ['concentrated author','author',f.member,large[0]!,2,20],
      ['concentrated assignee','assignee',f.member,large[0]!,3,20],
    ] as const) await t.test(statistics + ' ' + label,async () => {
      const principal = role === 'reader' ? 'role:viewer' : role;
      await pool.query("UPDATE permission_rules SET principals=ARRAY[$1,'role:admin'] WHERE action='issue.view'",[principal]);
      const path = '/plans/' + plan.id + '/items?limit=50';
      let result:Response|undefined;
      const queries = await captureQueries('taskcup-tql',async () => {result = await f.request(actor,path);});
      const page = await response<Page<PlanWorkItem>>(result!,200);
      assert.ok(page.nextCursor);
      const next = await response<Page<PlanWorkItem>>(await f.request(actor,path + '&cursor=' + page.nextCursor),200);
      assert.deepEqual([...page.items,...next.items].map(({key}) => key),
        Array.from({length:100},(_,i) => firstProject.key + '-' + (firstNumber + i*step)));
      assert.equal(page.items.length,50);
      assert.ok(queries.length <= 18,'batched page hydration: ' + queries.length);
      const roots:PlanNode[] = [];
      const indexes = new Set<string>();
      for (const query of queries.filter(query => /\bissues\b/.test(query.sql))) {
        const root = await analyzedPlan(pool,query,true);
        roots.push(root);
        if (query.sql.includes('__taskcup_cursor')) {
          for (const node of planNodes(root)) {
            if (node['Actual Loops'] > 0 && node['Index Name'] && node['Node Type'].startsWith('Index'))
              indexes.add(node['Index Name']);
          }
        }
      }
      const nodes = roots.flatMap(planNodes).filter(node => node['Actual Loops'] > 0);
      const issueScans = nodes.filter(node => node['Relation Name'] === 'issues');
      const visited = issueScans.reduce((sum,node) => sum + node['Actual Loops'] * (node['Actual Rows'] +
        Number(('Rows Removed by Filter' in node && node['Rows Removed by Filter']) || 0)),0);
      const blocks = roots.reduce((sum,node) => sum + (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0),0);
      t.diagnostic(statistics + ' ' + label + ': ' + blocks + ' buffers, ' + visited + ' issue rows, ' + queries.length + ' queries');
      assert.ok(!issueScans.some(node => node['Node Type'] === 'Seq Scan'));
      const expectedIndex = {reader:'issues_project_id_number_key',author:'plans_issues_by_reporter',assignee:'issues_by_assignee'}[role];
      assert.ok(visited < 4000,'visited ' + visited + ' issue rows');
      assert.ok(indexes.has(expectedIndex),'expected an ordered scan on ' + expectedIndex + ': ' + [...indexes].join(', '));
      assert.ok(blocks < (role === 'reader' ? 13500 : 37000),'read ' + blocks + ' buffers');
      assert.ok(!nodes.some(node => node['Node Type'].includes('Sort') && (node.Plans?.[0]?.['Actual Rows'] ?? 0) > projects.length*51));
    });
  }
});

test('plan summary over 50 nonempty projects and 200000 issues reads each source issue once for each audience',async t => {
  const f = await issueFixture(t,undefined,pageDataset);
  const pool = f.db.pool;
  const {rows:projects} = await pool.query<{id:string}>('SELECT id FROM projects WHERE key=ANY($1) ORDER BY id',[keys]);
  const ids = projects.map(({id}) => id);
  await pool.query(`INSERT INTO project_members SELECT id,$2::uuid,'admin' FROM unnest($1::uuid[]) id
    UNION ALL SELECT id,$3::uuid,'viewer' FROM unnest($1::uuid[]) id`,[ids,f.admin.id,f.viewer.id]);
  for (const id of ids) await pool.query(`UPDATE issues SET
    author_id=CASE WHEN number%20=0 THEN $1 ELSE author_id END,
    assignee_id=CASE WHEN number%20=1 THEN $1 ELSE assignee_id END
    WHERE project_id=$2 AND number BETWEEN 1 AND 2000 AND number%20 IN (0,1)`,[f.viewer.id,id]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Сводка пятидесяти причалов',access:'authenticated',sources:ids.map(id => ({kind:'project',id})),
  }),201);
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,statistics,tables);
    for (const [principal,total] of [['role:viewer',200_000],['author',5000],['assignee',5000]] as const) {
      await pool.query("UPDATE permission_rules SET principals=ARRAY[$1,'role:admin'] WHERE action='issue.view'",[principal]);
      let result:Response|undefined;
      const queries = await captureQueries('taskcup-tql',async () => {
        result = await f.request(f.viewer,'/plans/' + plan.id + '/summary');
      });
      t.diagnostic(statistics + ' ' + principal + ' HTTP ' + result!.status + ' ' + (result!.ok ? '' : JSON.stringify(await result!.clone().json())));
      const summary = await response<PlanWorkSummary>(result!,200);
      assert.equal(summary.total,total);
      assert.ok(queries.length <= 12,'summary queries: ' + queries.length);
      const roots:PlanNode[] = [];
      for (const query of queries.filter(query => /\bissues\b/.test(query.sql))) roots.push(await analyzedPlan(pool,query,true));
      const nodes = roots.flatMap(planNodes).filter(node => node['Actual Loops'] > 0);
      const issueScans = nodes.filter(node => node['Relation Name'] === 'issues');
      const visited = issueScans.reduce((sum,node) => sum + node['Actual Loops'] * (node['Actual Rows'] +
        Number(('Rows Removed by Filter' in node && node['Rows Removed by Filter']) || 0)),0);
      const blocks = roots.reduce((sum,node) => sum + (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0),0);
      const scans = issueScans.map(node => ({type:node['Node Type'],index:node['Index Name'],cond:node['Index Cond'],
        loops:node['Actual Loops'],rows:node['Actual Rows']}));
      t.diagnostic('SUMMARY ' + JSON.stringify({statistics,principal,blocks,visited,queries:queries.length,scans}));
      assert.ok(!issueScans.some(node => node['Node Type'] === 'Seq Scan'));
      assert.ok(!issueScans.some(node => node['Node Type'].startsWith('Index') && !node['Index Cond']),
        'an issue index is read without a key: ' + JSON.stringify(scans));
      assert.ok(visited <= 1.1*total + 1000,'visited ' + visited + ' issue rows');
      assert.ok(blocks < (total > 5000 ? 60_000 : 30_000),'read ' + blocks + ' buffers');
    }
  }
});
