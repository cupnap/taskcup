import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const dataset=perfIssues('AIWORK',200_000);

for (const stats of perfStatsModes()) test('Insight revisions allow eight parallel issue edits during a 1,000-issue reassignment ('+stats+')',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  const project=await perfProject(f.db.pool,'AIWORK');
  assert.equal(project.lastNumber,200_000);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')",
    [project.id,f.admin.id,f.member.id]);
  await f.db.pool.query(`UPDATE permission_rules r SET principals=array_append(principals,'assignee')
    FROM projects p WHERE p.id=$1 AND r.scheme_id=p.permission_scheme_id AND r.action='issue.view'`,[project.id]);
  // Limit lock waits on the measured edits while the batch transaction is open.
  await f.db.pool.query(`CREATE FUNCTION insight_perf_edit_lock_timeout() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM set_config('lock_timeout','50ms',true);
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER insight_perf_edit_lock_timeout BEFORE UPDATE OF assignee_id ON issues
      FOR EACH ROW WHEN (OLD.number <= 24) EXECUTE FUNCTION insight_perf_edit_lock_timeout()`);
  await analyzePerfTables(f.db.pool,stats,['issues','projects','permission_rules']);

  for (let run=1;run<=3;run++) {
    const bulk=await f.db.pool.connect();
    try {
      await bulk.query('BEGIN');
      const start=run*1000;
      const changed=await bulk.query(`UPDATE issues SET assignee_id=$2 WHERE project_id=$1
        AND number>$3 AND number<=$3+1000`,[project.id,f.member.id,start]);
      assert.equal(changed.rowCount,1000);
      const edits=await Promise.all(Array.from({length:8},async (_,index)=>{
        const key='AIWORK-'+((run-1)*8+index+1);
        const began=performance.now();
        const res=await f.request(f.admin,'/issues/'+key,'PATCH',{assigneeId:f.admin.id});
        const body=await res.json() as Issue;
        return {key,status:res.status,body,elapsed:performance.now()-began};
      }));
      const p95=edits.map(edit=>edit.elapsed).sort((a,b)=>a-b)[Math.ceil(edits.length*0.95)-1]!;
      t.diagnostic(stats+' run '+run+' eight PATCH p95 '+p95.toFixed(1)+' ms; statuses '+edits.map(edit=>edit.status).join(','));
      for (const {key,status,body} of edits) {
        assert.equal(status,200,key+' '+JSON.stringify(body));
        assert.equal(body.assigneeId,f.admin.id,key);
      }
      assert.ok(p95<300,'Issue edits exceeded the 300 ms budget');
      await bulk.query('COMMIT');
    } finally {
      await bulk.query('ROLLBACK');
      bulk.release();
    }
  }
});
