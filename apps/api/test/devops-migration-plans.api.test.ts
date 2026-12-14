// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isolateBackfillReadiness} from '../src/core/backfill-readiness';
import {jiraIssueIdsPortionSql} from '../src/modules/devops/backfills';
import {QueryService} from '../src/modules/query';
import {seedPerfIssues} from '../src/seed-perf';
import {seedGrowingBuilds} from './devops-growth-fixture';
import {createTestServer,type TestDataset} from './harness';
import {issueFixture} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

const tables = ['issues','devops_records','devops_issue_links','devops_issue_evidence','devops_jira_issue_ids'];
const key = 'LOGISTICS';
const projectKeys = [key,'DEPOT','DISPATCH','FLEET'];
const dataset:TestDataset = {name:'devopsmigrationplans',sources:[__filename,require.resolve('./devops-growth-fixture'),...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    await pool.query('ALTER TABLE issues DISABLE TRIGGER devops_assign_jira_issue_id');
    for (const projectKey of projectKeys) await seedPerfIssues(pool,projectKey,50_000,{analyze:false});
    await pool.query('ALTER TABLE issues ENABLE TRIGGER devops_assign_jira_issue_id');
    // A filled prefix and scattered IDs assigned on demand further ahead.
    await pool.query(`INSERT INTO devops_jira_issue_ids(issue_id)
      SELECT id FROM issues WHERE id<'a0000000-0000-0000-0000-000000000000' OR number%41=5 ORDER BY id`);
    const {rows:[project]} = await pool.query<{id:string;lead_id:string}>('SELECT id,lead_id FROM projects WHERE key=$1',[key]);
    assert.ok(project);
    await seedGrowingBuilds(pool,project.id,project.lead_id,12_500);
    // A partially filled projection, with legacy records still in the backlog.
    await pool.query(`WITH records AS (
      INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,
        revision,last_updated,status,item,evidence_projected)
      SELECT $1,$2,'jenkins','migration-fixture',n::text,'build',1,now()-n*interval '3 minutes',
        CASE WHEN n%5=0 THEN 'failed' ELSE 'successful' END,
        jsonb_build_object('displayName','Проверка конвейера терминала №'||n),false
      FROM generate_series(1,2500) n RETURNING id,external_id
    )
    INSERT INTO devops_issue_links(record_id,issue_id)
    SELECT r.id,i.id FROM records r JOIN issues i ON i.project_id=$1 AND i.number=r.external_id::int*4+1`,
    [project.id,project.lead_id]);
  },
};

type PlanNode = {
  'Node Type':string;
  'Relation Name'?:string;
  'Index Name'?:string;
  'Index Cond'?:string;
  'Parent Relationship'?:string;
  'Subplan Name'?:string;
  'Conflict Arbiter Indexes'?:string[];
  'Plan Rows':number;
  Plans?:PlanNode[];
};

function planNodes(node:PlanNode,projectPermissions = false):{node:PlanNode;projectPermissions:boolean}[] {
  const permissions = projectPermissions || node['Subplan Name']?.startsWith('CTE query_projects_') === true;
  return [{node,projectPermissions:permissions},...(node.Plans ?? []).flatMap(child=>planNodes(child,permissions))];
}

test('DevOps Jira ID backfill portions use a bounded keyset and conflict index',async t=>{
  const {db,close} = await createTestServer(undefined,dataset);
  t.after(close);
  const size = 500;
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,mode,tables);
    await t.test(mode,async t=>{
      for (const after of [null,'40000000-0000-0000-0000-000000000000','c0000000-0000-0000-0000-000000000000']) {
        const {rows} = await db.pool.query<{ 'QUERY PLAN':{Plan:PlanNode}[] }>(
          'EXPLAIN (FORMAT JSON) '+jiraIssueIdsPortionSql,[after,size],
        );
        const plan = rows[0]!['QUERY PLAN'][0]!.Plan;
        const position = after ?? 'start';
        t.diagnostic(position+' '+JSON.stringify(plan));
        const nodes = planNodes(plan).map(({node})=>node);
        const scans = nodes.filter(node=>node['Node Type']==='Seq Scan').map(node=>node['Relation Name']);
        assert.deepEqual(scans,[],position);
        const issues = nodes.find(node=>node['Index Name']==='issues_pkey');
        assert.ok(issues,position);
        if (after) assert.ok(issues['Index Cond']?.includes('id >'),position);
        assert.deepEqual(nodes.find(node=>node['Relation Name']==='devops_jira_issue_ids')?.['Conflict Arbiter Indexes'],
          ['devops_jira_issue_ids_pkey'],position);
        for (const sort of nodes.filter(node=>node['Node Type']==='Sort')) {
          assert.ok(sort.Plans?.every(input=>input['Plan Rows']<=size),position);
        }
      }
    });
  }
});

test('Pending DevOps evidence and Jira IDs use indexes on 200,000 issues before and after ANALYZE',async t=>{
  const f = await issueFixture(t,undefined,dataset);
  const {rows:[issue]} = await f.db.pool.query<{id:string;project_id:string}>(`
    SELECT i.id,i.project_id FROM issues i JOIN projects p ON p.id=i.project_id WHERE p.key=$1 AND i.number=5`,[key]);
  assert.ok(issue);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[issue.project_id,f.member.id]);
  isolateBackfillReadiness();
  const actor = {id:f.member.id,sysadmin:false,sessionId:''};
  const query = f.app.get(QueryService);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(f.db.pool,mode,tables);
    const jira = await f.db.pool.query<{ 'QUERY PLAN':string }>(
      'EXPLAIN SELECT jira_id::text AS id FROM devops_jira_issue_ids WHERE issue_id=$1',[issue.id],
    );
    assert.match(jira.rows.map(row=>row['QUERY PLAN']).join('\n'),/Index Scan using devops_jira_issue_ids_pkey/,mode);
    await query.exportSnapshot(actor,'project = '+key+' AND development[builds].passing > 1 ORDER BY rank',async (client,plan)=>{
      const sort = plan.order.map(({column,direction,nulls})=>column+' '+direction+' NULLS '+nulls).join(',');
      const {rows} = await client.query<{ 'QUERY PLAN':{Plan:PlanNode}[] }>(
        'EXPLAIN (FORMAT JSON) SELECT * FROM ('+(plan.pageSql ?? plan.sql)+') page ORDER BY '+sort+',id LIMIT 51',
        plan.values,
      );
      const explain = rows[0]!['QUERY PLAN'][0]!.Plan;
      t.diagnostic(mode+' '+JSON.stringify(explain));
      const nodes = planNodes(explain);
      assert.equal(nodes.filter(({node})=>node['Index Name']==='devops_evidence_backlog').length,1,mode);
      assert.equal(nodes.filter(({node})=>node['Index Name']==='devops_issue_links_pkey').length,1,mode);
      for (const {node,projectPermissions} of nodes) {
        if (node['Node Type']==='Sort') assert.ok(node['Plan Rows']<200_000,mode);
        if (node['Node Type']!=='Seq Scan') continue;
        const relation = node['Relation Name'];
        assert.ok(relation!=='devops_records' && relation!=='devops_issue_links',mode+' '+relation);
        // The ACL's inherited EXISTS for author/assignee grants can appear as
        // an InitPlan. The searchable issue page itself must use an index.
        if (relation==='issues') assert.ok(projectPermissions && node['Parent Relationship']==='InitPlan',mode+' issue page');
      }
    });
  }
});
