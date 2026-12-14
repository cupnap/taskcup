import {perfIssues,perfProject} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';
import type {TestDataset} from './harness';
import {Pool} from 'pg';

const issues=perfIssues('ROUTES',200000);
export const tables=['issues','automation_rules','automation_runs'];
export const fixture:TestDataset={name:'automation200k',sources:[__filename,...issues.sources],async build(pool){
  const seed=new Pool({connectionString:pool.options.connectionString,options:'-c transaction_timeout=180000'});
  try {
    await issues.build(seed);
    await disablePerfAutoAnalyze(seed,tables.slice(1));
    const p=await perfProject(seed,'ROUTES');
    await seed.query(`INSERT INTO automation_rules(project_id,name,enabled,actor_id,owner_id,notify_on_error,project_ids,trigger,steps)
      SELECT $1,'Отгрузка по маршруту '||n,true,$2,$2,true,ARRAY[$1::uuid],
      '{"kind":"manual","inputs":[]}','[{"kind":"comment","body":"Готово"}]' FROM generate_series(1,150) n`,[p.id,p.ownerId]);
    await seed.query(`INSERT INTO automation_runs(rule_id,source,rule_version,project_id,issue_id,status,steps,trace)
      SELECT (SELECT id FROM automation_rules ORDER BY id LIMIT 1),'seed:'||i.number,1,i.project_id,i.id,'success',1,
        jsonb_build_array(jsonb_build_object('step',0,'issueId',i.id)) FROM issues i WHERE i.project_id=$1`,[p.id]);
  } finally {
    await seed.end();
  }
}};
