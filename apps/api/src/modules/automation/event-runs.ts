import {wakeWorkOnCommit,type Transaction} from '../../core';
import {unavailableCommentCode} from './comment-policy';
import {maxAutomationChainDepth} from './webhook-chain';

type EventRun={id:string;version:number;context:Record<string,unknown>;skipped?:true};

export async function insertEventRuns({client,publish}:Transaction,jobs:EventRun[],source:string,depth:number,
  projectId:string|null,issueId:string|null,initiatorId:string|null,worklogRestriction:string|null) {
  const limited=depth>maxAutomationChainDepth;
  const inserted=await client.query<{id:string;rule_id:string;rule_project_id:string|null;status:string}>(`
    INSERT INTO automation_runs(rule_id,rule_version,source,project_id,issue_id,initiator_id,context,chain_depth,status,code,writer_xid,worklog_restriction,finished_at)
    SELECT j.id,j.version,$2,$3,$4,$5,CASE WHEN $7 THEN jsonb_strip_nulls(jsonb_build_object('commentSource',j.context->'commentSource')) ELSE j.context END,$6,
      CASE WHEN j.skipped THEN 'skipped' WHEN $7 THEN 'limited' ELSE 'queued' END,
      CASE WHEN j.skipped THEN $9 WHEN $7 THEN 'AUTOMATION_CHAIN_LIMIT' END,
      CASE WHEN $7 AND j.skipped IS NOT TRUE THEN pg_current_xact_id() END,$8,
      CASE WHEN j.skipped THEN clock_timestamp() END
    FROM jsonb_to_recordset($1::jsonb) j(id uuid,version int,context jsonb,skipped boolean)
    ON CONFLICT(rule_id,source) DO NOTHING RETURNING id,rule_id,rule_project_id,status`,
  [JSON.stringify(jobs),source,projectId,issueId,initiatorId,Math.min(depth,maxAutomationChainDepth),
    limited,worklogRestriction,unavailableCommentCode]);
  if (inserted.rows.some(row=>row.status==='queued')) wakeWorkOnCommit(client,'automation_runs');
  // An inaccessible comment only has a journal entry. It cannot start a chain or emit a completion event.
  if (limited) for (const row of inserted.rows) if (row.status==='limited') publish({type:'automation.run.finished',payload:{
    runId:row.id,ruleId:row.rule_id,status:'limited',projectId:row.rule_project_id??undefined,
    issueId:row.rule_project_id ? issueId??undefined : undefined}});
}
