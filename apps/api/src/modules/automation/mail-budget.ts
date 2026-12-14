import type {PoolClient} from 'pg';
import {ApiError} from '../../core';
import {positiveInteger} from '../../core/outbox';
import {automationQueueOwner} from './project-queue';

const limited=()=>new ApiError(409,'AUTOMATION_MAIL_LIMIT','Automation email limit reached');

export async function reserveAutomationMail(client:PoolClient,id:string,runId:string,ruleId:string,projectId:string|null,recipients:number) {
  const runCap=positiveInteger('AUTOMATION_MAIL_RUN_LIMIT',100);
  const projectCap=positiveInteger('AUTOMATION_MAIL_PROJECT_LIMIT',1000);
  const ruleCap=positiveInteger('AUTOMATION_MAIL_RULE_LIMIT',100);
  const owner=automationQueueOwner(projectId);
  const run=await client.query(`UPDATE automation_runs SET reserved_mail_count=reserved_mail_count+$2
    WHERE id=$1 AND reserved_mail_count<=$3::int-$2 RETURNING id`,[runId,recipients,runCap]);
  if (!run.rowCount) throw limited();

  // Updating the same budget rows makes concurrent repeatable-read transactions retry
  // with a fresh snapshot before they count and reserve the daily allowance.
  await client.query(`INSERT INTO automation_mail_budget_locks(scope,subject) VALUES(1,$1),(2,$2)
    ON CONFLICT(scope,subject) DO UPDATE SET subject=excluded.subject`,[owner,ruleId]);
  const {rows:[daily]}=await client.query<{full:boolean}>(`SELECT
    (SELECT coalesce(sum(recipients),0) FROM automation_mail_reservations
      WHERE queue_owner=$1 AND reserved_at>statement_timestamp()-interval '24 hours')>$3::int-$5
    OR (SELECT coalesce(sum(recipients),0) FROM automation_mail_reservations
      WHERE rule_id=$2 AND reserved_at>statement_timestamp()-interval '24 hours')>$4::int-$5 AS full`,
  [owner,ruleId,projectCap,ruleCap,recipients]);
  if (daily!.full) throw limited();
  await client.query(`INSERT INTO automation_mail_reservations(id,queue_owner,rule_id,recipients)
    VALUES($1,$2,$3,$4)`,[id,owner,ruleId,recipients]);
  await client.query(`DELETE FROM automation_mail_reservations WHERE id IN (
    SELECT id FROM automation_mail_reservations WHERE reserved_at<=statement_timestamp()-interval '24 hours'
    ORDER BY reserved_at,id LIMIT 100 FOR UPDATE SKIP LOCKED)`);
}
