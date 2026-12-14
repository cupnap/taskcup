// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capturePlans,planNodes} from './fixtures/plan-capture';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

test('issue and project grants read only the selected schemes on a 200,000 issue installation',async t=>{
  const f=await issueFixture(t,undefined,perfIssues('PERF',200_000));
  const {pool}=f.db;
  const project=await perfProject(pool,'PERF');
  await pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[project.id,f.member.id]);
  // Populate the same dictionaries an installation with many independent schemes reads.
  const {rows:relations}=await pool.query<{tablename:string}>(`SELECT tablename FROM pg_tables
    WHERE schemaname=current_schema() AND tablename IN ('issues','permission_rules','permission_schemes','permission_extension_rules')`);
  const tables=relations.map(({tablename})=>tablename);
  await disablePerfAutoAnalyze(pool,tables);
  await pool.query(`WITH schemes AS (
    INSERT INTO permission_schemes(name) SELECT 'Отдел доставки '||n FROM generate_series(1,1000) n RETURNING id
  ) INSERT INTO permission_rules(scheme_id,action,principals)
    SELECT s.id,r.action,r.principals FROM schemes s CROSS JOIN permission_rules r
    WHERE r.scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[project.id]);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,tables);
    for (const path of ['/issues/PERF-92713','/projects/'+project.id,'/projects?limit=10']) {
      const {result,plans}=await capturePlans(/FROM subjects i JOIN | AS actions\s+FROM (?:project_)?permission_rules/,
        ()=>f.request(f.member,path));
      const body=await response<{actions:string[]}|{items:{id:string;actions:string[]}[]}>(result,200);
      const target='items' in body?body.items.find(row=>row.id===project.id):body;
      assert.ok(target?.actions.includes('crm.notes.view'));
      assert.ok(plans.length>0 && plans.length<=2,mode+' '+path+' grant lookups: '+plans.length);
      const executed=plans.flatMap(({plan})=>planNodes(plan)).filter(node=>(node['Actual Loops']??0)>0);
      for (const table of ['permission_rules','permission_extension_rules']) {
        assert.ok(executed.some(node=>node['Index Name']===table+'_pkey'),mode+' '+path+' '+table);
      }
      const scans=executed.filter(node=>node['Node Type']==='Seq Scan'
        && ['issues','permission_rules','permission_extension_rules'].includes(node['Relation Name']??''));
      assert.deepEqual(scans,[],mode+' '+path+' '+JSON.stringify(scans));
      t.diagnostic(mode+' '+path+' grant queries: '+plans.length);
    }
  }
});
