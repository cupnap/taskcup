import type {WorkflowApprovalStep} from '@taskcup/shared';
import type {AccessService, Transaction} from '../../core';
import {recordIssueChangesFrom} from '../issues';
import {approvalCandidatesBatch, type ApprovalCandidates} from './approval-sources';
import {approvalReaders} from './approval-readers';
import type {ApprovalIssue} from './approval-storage';

export type ApprovalReplacement = {
  issue: ApprovalIssue;
  workflowId: string;
  roundId?: string;
  step?: WorkflowApprovalStep;
  // A portion may store the first part of a large roster and continue it later.
  candidates?: ApprovalCandidates;
  partial?: boolean;
};

export async function rebuildApprovalRounds(tx: Transaction, access: AccessService, projectId: string, actorId: string,
  configurationVersion: number, affected: ApprovalReplacement[]) {
  const created = new Map<string, string>();
  if (!affected.length) return created;
  const {client} = tx;
  const cancelled = affected.flatMap(({roundId}) => roundId ? [roundId] : []);
  const cancelledOnly = affected.flatMap(({roundId,step}) => roundId && !step ? [roundId] : []);
  const replacing = affected.flatMap(item => item.step ? [{...item, step: item.step}] : []);
  const computed = await approvalCandidatesBatch(client, access, replacing.filter(item => !item.candidates));
  const targets = replacing.map(({issue, workflowId, step, candidates, partial}) =>
    ({id: issue.id, workflowId, step, partial: !!partial, ...(candidates ?? computed.get(issue.id)!)}));
  const readers = await approvalReaders(client,access,projectId,targets.filter(target => !target.checked).map(target =>
    ({...target,requireVote:target.groupIds.length>0})));

  if (cancelled.length) {
    await client.query(`UPDATE workflow_approval_rounds SET state='cancelled',completed_at=clock_timestamp(),
      completed_xid=pg_current_xact_id(),version=version+1,latest=latest AND id=ANY($2::uuid[])
      WHERE id=ANY($1::uuid[]) AND state='pending'`, [cancelled,cancelledOnly]);
    if (cancelledOnly.length)
      await client.query("UPDATE workflow_approval_search SET state='cancelled' WHERE round_id=ANY($1::uuid[])", [cancelledOnly]);
  }
  if (targets.length) {
    const newPlacements = replacing.flatMap(({issue,roundId}) => roundId ? [] : [issue.id]);
    if (newPlacements.length) await client.query(`UPDATE workflow_approval_rounds SET latest=false
      WHERE project_id=$1 AND issue_id=ANY($2::uuid[]) AND latest`, [projectId,newPlacements]);
    const {rows} = await client.query<{roundId: string; issueId: string; userIds: string[]}>(`
      WITH target AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset($2::jsonb) d(id uuid,"workflowId" uuid,step jsonb,"groupIds" uuid[],"userIds" uuid[],
          exceeded boolean,partial boolean)
      ), rounds AS (
        INSERT INTO workflow_approval_rounds
          (project_id,issue_id,workflow_id,status_id,approved_status_id,declined_status_id,name,
           required_approvals,source_group_ids,configuration_version,approver_limit_exceeded,roster_building)
        SELECT $1,d.id,d."workflowId",(d.step->>'statusId')::uuid,(d.step->>'approvedStatusId')::uuid,
          (d.step->>'declinedStatusId')::uuid,d.step->>'name',(d.step->>'requiredApprovals')::int,d."groupIds",$3,d.exceeded,d.partial
        FROM target d RETURNING id,issue_id
      ), roster AS (
        SELECT r.id,r.issue_id,d."userIds" FROM rounds r JOIN target d ON d.id=r.issue_id
      ), participants AS (
        INSERT INTO workflow_approval_people(round_id,user_id)
        SELECT r.id,u.user_id FROM roster r CROSS JOIN LATERAL unnest(r."userIds") u(user_id)
      ), projected AS (
        INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
        SELECT $1,r.issue_id,r.id,'pending',r."userIds" FROM roster r
        ON CONFLICT (project_id,issue_id) DO UPDATE SET round_id=excluded.round_id,state=excluded.state,approver_ids=excluded.approver_ids
      )
      SELECT id AS "roundId",issue_id AS "issueId","userIds" FROM roster`, [projectId, JSON.stringify(targets.map(target => ({
      ...target,userIds: [...(target.checked ? target.userIds : readers.get(target.id) ?? [])].sort(),
    }))), configurationVersion]);
    // The operation's completion is published by its worker. Mail is already
    // durable and can be queued in the same bounded transaction as each roster.
    const {enqueueMailNoticeBatch} = await import('../mail');
    await enqueueMailNoticeBatch(client,'workflow.approval.required',rows.map(({roundId,userIds}) => ({reference:roundId,userIds})));
    for (const {issueId,roundId} of rows) created.set(issueId,roundId);
  }
  await recordIssueChangesFrom(tx, actorId, {
    sql: `SELECT item.id AS issue_id,'approvalStatus' AS field,changes.before,changes.after
      FROM jsonb_to_recordset($1::jsonb) item(id uuid,cancelled boolean,opened boolean)
      CROSS JOIN LATERAL (
        SELECT to_jsonb('pending'::text) AS before,to_jsonb('cancelled'::text) AS after WHERE item.cancelled
        UNION ALL SELECT 'null'::jsonb,to_jsonb('pending'::text) WHERE item.opened
      ) changes`,
    values: [JSON.stringify(affected.map(({issue, roundId, step}) => ({id: issue.id, cancelled: !!roundId, opened: !!step})))],
  });
  return created;
}
