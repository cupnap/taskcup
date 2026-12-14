import {DatabaseError,type PoolClient} from 'pg';
import {backfillReady,registerBackfill} from '../../core/backfills';
import {setWorkerTimeouts,withWorkerSavepoint} from '../../core/issue-transfer';
import {automationRunsReady} from './project-queue';

const runQueueBackfill = 'automation.run_queue';
const removedUsageBackfill = 'automation.removed_run_usage';
const usageTables = ['automation_project_usage','automation_usage'];

async function countLegacyPortion(client:PoolClient, source:string, values:unknown[]) {
  // Match admission's lock order by writing project counters before the site counters.
  const {rows:[result]} = await client.query<{lastId:string|null;count:number}>(`
    WITH ${source}, usage AS MATERIALIZED (
      SELECT CASE WHEN coalesce(s.site_wide,d.project_ids IS NULL) THEN '00000000-0000-0000-0000-000000000000'::uuid
                  ELSE coalesce(r.project_id,'00000000-0000-0000-0000-000000000000'::uuid) END AS owner,
        date_trunc('month',r.created_at AT TIME ZONE 'UTC')::date AS month,count(*) AS executions
      FROM filled r LEFT JOIN automation_legacy_rule_scopes s ON s.rule_id=r.rule_id
      LEFT JOIN automation_rules d ON d.id=r.rule_id
      WHERE r.steps>0 AND r.created_at >= (SELECT automation_legacy_meter_start())
      GROUP BY 1,2
    ), projects AS (
      INSERT INTO automation_project_usage(queue_owner,month,executions)
      SELECT owner,month,executions FROM usage ORDER BY month,owner
      ON CONFLICT(month,queue_owner) DO UPDATE SET executions=automation_project_usage.executions+excluded.executions
      RETURNING month
    ), site AS (
      INSERT INTO automation_usage(month,executions)
      SELECT month,sum(executions)::bigint FROM usage
      JOIN (SELECT DISTINCT month FROM projects) p USING(month) GROUP BY month ORDER BY month
      ON CONFLICT(month) DO UPDATE SET executions=automation_usage.executions+excluded.executions
    )
    SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS "lastId",count(*)::int AS count FROM batch`, values);
  return result!;
}

function projectLegacyRuns(client:PoolClient,source:string,values:unknown[]) {
  return countLegacyPortion(client,`
    batch AS MATERIALIZED (${source}), filled AS (
      UPDATE automation_runs r SET queue_owner=coalesce(r.project_id,'00000000-0000-0000-0000-000000000000'::uuid)
      FROM batch WHERE r.id=batch.id RETURNING r.rule_id,r.project_id,r.steps,r.created_at
    )`,values);
}

registerBackfill({
  name: runQueueBackfill,
  touches: ['automation_runs','automation_run_queue_owners',...usageTables],
  fill: (client,after,size) => projectLegacyRuns(client,`
      SELECT id FROM automation_runs WHERE queue_owner IS NULL AND ($1::uuid IS NULL OR id>$1)
      ORDER BY id LIMIT $2 FOR NO KEY UPDATE
    `,[after,size]),
});

registerBackfill({
  name: removedUsageBackfill,
  requires: runQueueBackfill,
  touches: ['automation_removed_legacy_runs',...usageTables],
  // The live cursor locks every legacy run before advancing. After it finishes,
  // all surviving runs have owners and no deletion can add another legacy row.
  fill: (client,after,size) => countLegacyPortion(client,`
    batch AS MATERIALIZED (
      SELECT id FROM automation_removed_legacy_runs WHERE ($1::uuid IS NULL OR id>$1)
      ORDER BY id LIMIT $2
    ), filled AS (
      DELETE FROM automation_removed_legacy_runs r USING batch WHERE r.id=batch.id
      RETURNING r.rule_id,r.project_id,r.created_at,1 AS steps
    )`,[after,size]),
});

export const legacyRunDispatchSql=`SELECT id FROM automation_runs
  WHERE queue_owner IS NULL AND ${automationRunsReady}
  ORDER BY ready_at,id LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED`;

export function legacyRunQueueReady() {
  return backfillReady(runQueueBackfill);
}

// Make the legacy job visible to the shared fair queue and move its historical
// charge to the counters atomically. The background cursor rechecks its NULL predicate.
export async function activateLegacyRun(client:PoolClient) {
  await setWorkerTimeouts(client,150);
  return withWorkerSavepoint(client,async()=> (await projectLegacyRuns(client,legacyRunDispatchSql,[])).count>0,error=>{
    if (error instanceof DatabaseError && error.code==='55P03') return false;
    throw error;
  });
}

export function pendingLegacyExecutionsSql(project?:string) {
  if (backfillReady(removedUsageBackfill)) return '0';
  const month="date_trunc('month',transaction_timestamp() AT TIME ZONE 'UTC')";
  const withinMonth=`created_at>=greatest(automation_legacy_meter_start(),${month} AT TIME ZONE 'UTC')
     AND created_at<(${month}+interval '1 month') AT TIME ZONE 'UTC'
     ${project ? 'AND project_id='+project : ''}`;
  // The completed check and both sources are read in the same snapshot as the usage counters.
  return `CASE WHEN EXISTS (SELECT FROM core_backfills WHERE name='${removedUsageBackfill}' AND completed_at IS NULL)
    THEN (SELECT count(*) FROM (
      SELECT rule_id FROM automation_runs WHERE queue_owner IS NULL AND steps>0 AND ${withinMonth}
      UNION ALL SELECT rule_id FROM automation_removed_legacy_runs WHERE ${withinMonth}
    ) r${project ? `
      LEFT JOIN automation_legacy_rule_scopes s ON s.rule_id=r.rule_id
      LEFT JOIN automation_rules d ON d.id=r.rule_id
      WHERE NOT coalesce(s.site_wide,d.project_ids IS NULL)` : ''}) ELSE 0 END`;
}

export async function waitingForAutomationMeter(client:Pick<PoolClient,'query'>) {
  if (backfillReady(removedUsageBackfill)) return false;
  const {rowCount} = await client.query('SELECT FROM core_backfills WHERE name=$1 AND completed_at IS NULL',[removedUsageBackfill]);
  return !!rowCount;
}
