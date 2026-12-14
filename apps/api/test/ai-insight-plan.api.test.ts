import assert from 'node:assert/strict';
import test from 'node:test';
import {AccessService} from '../src/core';
import {insightScopeQuery} from '../src/modules/ai-drafts/insights';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture} from './issues-fixture';
import {seedPool} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: Plan[];
};

function nodes(plan:Plan):Plan[] {
  return [plan,...(plan.Plans ?? []).flatMap(nodes)];
}

test('Insight snapshot checks use the project and revision index without reading issue rows before and after ANALYZE',async t=>{
  const f=await issueFixture(t);
  const {pool}=f.db;
  const tables=['issues','ai_insight_visibility_changes'];
  await disablePerfAutoAnalyze(pool,tables);
  const seeds=seedPool();
  let busyProject:{id:string;ownerId:string};
  try {
    const other=await seedPerfIssues(seeds,'DEPOT',100_000,{analyze:false});
    busyProject=await seedPerfIssues(seeds,'ROUTE',100_000,{analyze:false});
    await seeds.query(`
      INSERT INTO ai_insight_visibility_changes(project_id,kind,revision)
      SELECT destination,CASE WHEN n%3=0 THEN 'scope' ELSE 'participants' END,(n+10)::text::xid8
      FROM unnest($1::uuid[]) destination CROSS JOIN generate_series(1,500000) n
    `,[[other.id,busyProject.id]]);
    await seeds.query(`
      INSERT INTO ai_insight_visibility_changes(project_id,kind,revision)
      SELECT $1,CASE WHEN n%7=0 THEN 'scope' ELSE 'participants' END,(n+10)::text::xid8
      FROM generate_series(1,4001) n
    `,[f.main.id]);
  } finally { await seeds.end(); }
  const access=f.app.get(AccessService);
  const queries=[
    insightScopeQuery(access,{id:f.viewer.id,sysadmin:false,sessionId:''},f.main.id,'3500:4000:3500,3501'),
    insightScopeQuery(access,{id:busyProject.ownerId,sysadmin:false,sessionId:''},busyProject.id,'3500:4000:3500,3501'),
  ];
  for (const mode of ['stale','fresh']) {
    if (mode==='fresh') await pool.query('ANALYZE '+tables.join(','));
    for (const [at,query] of queries.entries()) {
      const {rows:[result]}=await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (FORMAT JSON) '+query.sql,query.values);
      const plan=nodes(result!['QUERY PLAN'][0].Plan);
      const label=mode+(at===0?' small project':' busy project');
      assert.ok(plan.every(node=>node['Relation Name']!=='issues'),label+': snapshot reopened the issue table');
      assert.ok(plan.filter(node=>node['Node Type']==='Sort' || node['Node Type']==='Incremental Sort')
        .every(sort=>nodes(sort).every(node=>node['Relation Name']!=='ai_insight_visibility_changes')),
      label+': snapshot sorted revision history');
      const changes=plan.filter(node=>node['Relation Name']==='ai_insight_visibility_changes');
      assert.equal(changes.length,2,label+': expected range and in-flight revision checks');
      for (const scan of changes) {
        assert.equal(scan['Index Name'],'ai_insight_visibility_changes_pkey',label+': '+JSON.stringify(scan));
        for (const column of ['project_id','kind','revision']) assert.ok(scan['Index Cond']?.includes(column),
          label+': missing '+column+' in '+JSON.stringify(scan));
      }
      t.diagnostic(label+': two project/kind/revision index probes, zero issue scans');
    }
  }
});
