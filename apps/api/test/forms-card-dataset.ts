import assert from 'node:assert/strict';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

export const key='FREIGHT';
export const total=200_000;
export const tables=['issues','issue_forms','form_templates','query_document_issue_rows'];
export const dataset:TestDataset={
  name:'formscard200k',
  sources:[__filename,...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const project=await seedPerfIssues(pool,key,total,{analyze:false});
    const {rows:[template]}=await pool.query<{id:string}>(`INSERT INTO form_templates
      (project_id,type_id,name,description,fields,access,enabled,lock_on_submit)
      SELECT project_id,id,'Акт приёмки','Дежурный фиксирует состояние груза',
        '[{"id":"a691bac3-e59b-4d9a-b6f3-8dd53d3adf4e","label":"Тема","kind":"text","required":true,"mapping":"title","help":"","options":[]}]',
        'limited',true,false
      FROM issue_types WHERE project_id=$1 AND is_default RETURNING id`,[project.id]);
    for (let start=0;start<total;start+=10_000) {
      const result=await maintenanceTransaction(pool,client=>client.query(`INSERT INTO issue_forms(issue_id,template_id,name,description,fields,answers,status,lock_on_submit,created_at)
        SELECT i.id,t.id,t.name,t.description,t.fields,jsonb_build_object(t.fields->0->>'id',i.title),
          CASE WHEN (i.number+copy.n)%3=0 THEN 'open' WHEN (i.number+copy.n)%3=1 THEN 'submitted' ELSE 'locked' END,
          false,statement_timestamp()-make_interval(days=>copy.n)
        FROM issues i CROSS JOIN form_templates t
        CROSS JOIN LATERAL generate_series(1,CASE WHEN i.number=$4 THEN 55 ELSE 3+(i.number/5)%9 END) copy(n)
        WHERE t.id=$2 AND i.project_id=$1 AND i.number>$3 AND i.number<=$3+10000 AND i.number%5 IN (0,1)`,
      [project.id,template!.id,start,total]));
      assert.ok(result.rowCount!>=25_000);
    }
  },
};
