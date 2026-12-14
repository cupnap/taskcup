import assert from 'node:assert/strict';
import {test} from 'node:test';
import '../src/generated/features';
import {legacyRunDispatchSql, pendingLegacyExecutionsSql} from '../src/modules/automation/queue-backfill';
import {purgeAutomationRunsSql} from '../src/modules/automation/retention';
import {webhookQueueRemainingSql} from '../src/modules/automation/webhook-admission';
import {migrate} from '../src/migrate';
import {withSeedBefore} from './automation-migration-fixture';

test('automation admission, legacy metering and journal retention use indexes before and after ANALYZE',async()=>{
  await withSeedBefore('2811',async pool=>{
    const {rows:[rule]}=await pool.query<{id:string;project_id:string}>(`INSERT INTO automation_rules(
      name,project_id,project_ids,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
      SELECT 'Учёт отгрузок за год',id,ARRAY[id],true,lead_id,lead_id,false,'{"kind":"manual","inputs":[]}','[]'
      FROM projects WHERE key='OPS' RETURNING id,project_id`);
    await pool.query('ALTER TABLE automation_runs SET (autovacuum_enabled=false)');
    const batchSize = 25_000;
    for (let start=1;start<=500_000;start+=batchSize) {
      await pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps,created_at)
        SELECT $1,1,'manual:dispatch:'||n,CASE WHEN n%5<>0 THEN $2::uuid END,
          CASE WHEN n%57=0 THEN 'queued' WHEN n%31=0 THEN 'failed' ELSE 'success' END,
          n%8,now()-(n%365)*interval '1 day'
        FROM generate_series($3::int,$4::int) n`,[rule!.id,rule!.project_id,start,start+batchSize-1]);
    }
    await migrate(pool);
    await pool.query('UPDATE automation_retention_settings SET days=14');
    for (const phase of ['stale','fresh']) {
      if (phase==='fresh') await pool.query('ANALYZE automation_runs,automation_removed_legacy_runs');
      const explain=async (sql:string,values:unknown[]=[])=>JSON.stringify((await pool.query('EXPLAIN (FORMAT JSON) '+sql,values)).rows);
      const dispatch=await explain(legacyRunDispatchSql);
      assert.match(dispatch,/"Index Name":"automation_legacy_run_dispatch_order"/,phase);
      assert.doesNotMatch(dispatch,/"Node Type":"(?:Seq Scan|Sort)"/,phase);
      for (const [owner,args] of [[undefined,[]],['$1',[rule!.project_id]]] as const) {
        const meter=await explain('SELECT '+pendingLegacyExecutionsSql(owner),[...args]);
        assert.match(meter,/"Index Name":"automation_legacy_run_meter"/,phase+' legacy meter');
        assert.doesNotMatch(meter,/"Node Type":"Seq Scan"[^{}]*"Relation Name":"automation_runs"/,phase+' legacy meter');
      }
      const retention=await explain(purgeAutomationRunsSql,[1000]);
      assert.match(retention,/"Index Name":"automation_runs_retention_order"/,phase);
      assert.doesNotMatch(retention,/"Node Type":"Seq Scan"[^{}]*"Relation Name":"automation_runs"/,phase);
      for (const owner of [rule!.project_id,'00000000-0000-0000-0000-000000000000']) {
        const {rows}=await pool.query('EXPLAIN (FORMAT JSON) '+webhookQueueRemainingSql(true),[owner,31]);
        const plan = JSON.stringify(rows);
        assert.match(plan,/"Index Name":"automation_legacy_webhook_queue"/,phase);
        assert.match(plan,/"Index Name":"automation_runs_project_ready"/,phase);
        assert.doesNotMatch(plan,/"Node Type":"(?:Seq Scan|Sort)"/,phase);
      }
    }
  });
});
