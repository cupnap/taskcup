import type {Actor, WorkflowApprovalRound, WorkflowApprovalStep} from '@taskcup/shared';
import {AccessService, wakeWorkOnCommit, type Transaction} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import {recordIssueChangesFrom, type IssueChange, type IssueConnection} from '../issues';
import {approvalReaders} from './approval-readers';
import {publishApprovalRequest} from './approval-events';
import {approvalSourceGroups} from './approval-sources';

export type ApprovalIssue = {id: string; projectId: string; statusId: string};
export type ApprovalRoundRow = {
  id: string; issueId: string; projectId: string; workflowId: string; statusId: string;
  approvedStatusId: string; declinedStatusId: string; name: string; state: WorkflowApprovalRound['state'];
  requiredApprovals: number | null;
  groupIds: string[];
  manuallyExcludedGroupUsers: string[];
  approverLimitExceeded: boolean;
  configurationVersion: number; initialRoster: boolean; initialXid: string | null; refreshSource: boolean; refreshPending: boolean; refreshActorId: string | null;
  version: number; requestedAt: Date; completedAt: Date | null; key: string; title: string;
};
export const roundColumns = `r.id,r.issue_id AS "issueId",r.project_id AS "projectId",r.workflow_id AS "workflowId",
  r.status_id AS "statusId",r.approved_status_id AS "approvedStatusId",r.declined_status_id AS "declinedStatusId",
  r.name,r.state,r.version,r.required_approvals AS "requiredApprovals",r.source_group_ids AS "groupIds",
  r.manually_excluded_group_users AS "manuallyExcludedGroupUsers",r.configuration_version AS "configurationVersion",
  r.approver_limit_exceeded AS "approverLimitExceeded",
  coalesce(r.roster_building AND r.initial_roster_xid IS NOT NULL,false) AS "initialRoster",
  r.initial_roster_xid::text AS "initialXid",r.source_refresh_pending AS "refreshSource",r.roster_refresh_pending AS "refreshPending",r.roster_refresh_actor_id AS "refreshActorId",r.requested_at AS "requestedAt",r.completed_at AS "completedAt"`;

export async function currentApprovalRevision(client: IssueConnection, issue: ApprovalIssue & {typeId: string}) {
  const {rows: [row]} = await client.query<{revision: number}>(`
    SELECT coalesce((approval_revisions ->> ($2::text || '/' || $3::text))::int,0) AS revision
    FROM workflow_schemes WHERE project_id=$1`, [issue.projectId, issue.typeId, issue.statusId]);
  return row?.revision ?? 0;
}

export function pendingApproval(client: IssueConnection, issue: ApprovalIssue, flowId: string, step: WorkflowApprovalStep) {
  return client.query(`SELECT 1 FROM workflow_approval_rounds WHERE issue_id=$1 AND project_id=$2 AND status_id=$3
    AND workflow_id=$4 AND approved_status_id=$5 AND declined_status_id=$6 AND state='pending'`,
  [issue.id, issue.projectId, issue.statusId, flowId, step.approvedStatusId, step.declinedStatusId]).then(result => !!result.rowCount);
}

export function blockingApproval(client: IssueConnection, issue: ApprovalIssue) {
  return client.query(`SELECT 1 WHERE EXISTS (
    SELECT FROM workflow_approval_rounds WHERE issue_id=$1 AND project_id=$2 AND state='pending'
  ) OR EXISTS (
    SELECT FROM workflow_approval_publication_placements WHERE issue_id=$1 AND project_id=$2 AND status_id=$3
  )`, [issue.id, issue.projectId, issue.statusId]).then(result => !!result.rowCount);
}

export async function eligibleApprovers(client: IssueConnection, access: AccessService, issue: ApprovalIssue, ids: readonly string[],
  requireVote = false) {
  if (!ids.length) return [];
  const readers = await approvalReaders(client,access,issue.projectId,[{id:issue.id,userIds:ids,requireVote}]);
  return [...(readers.get(issue.id) ?? [])].sort();
}

export async function activeApprovalPeople(client: IssueConnection, roundId: string) {
  const {rows} = await client.query<{id: string}>(`SELECT user_id AS id FROM workflow_approval_people
    WHERE round_id=$1 AND removed_at IS NULL ORDER BY user_id`, [roundId]);
  return rows.map(row => row.id);
}

export type RosterChange = {
  issue: ApprovalIssue; roundId: string; before: number; roster: string[]; removed: string[]; added: string[];
};

export async function parkApprovalRounds(client: IssueConnection, roundIds: string[]) {
  if (!roundIds.length) return;
  await client.query(`
    WITH parked AS (
      UPDATE workflow_approval_rounds SET approver_limit_exceeded=true,version=version+1
      WHERE id=ANY($1::uuid[]) AND NOT approver_limit_exceeded RETURNING id
    ), removed AS (
      UPDATE workflow_approval_people p SET removed_at=clock_timestamp()
      FROM parked a WHERE p.round_id=a.id AND p.round_id=ANY($1::uuid[]) AND p.removed_at IS NULL
    )
    UPDATE workflow_approval_search s SET approver_ids='{}' FROM parked a WHERE s.round_id=a.id`,[roundIds]);
}

export async function finishApprovalRosters(tx: Transaction, roundIds: string[]) {
  if (!roundIds.length) return;
  await tx.client.query(`UPDATE workflow_approval_rounds SET roster_building=false,source_refresh_pending=false,roster_refresh_pending=false,roster_refresh_actor_id=NULL
    WHERE id=ANY($1::uuid[]) AND state='pending' AND (roster_building OR source_refresh_pending OR roster_refresh_pending)
      AND NOT approver_limit_exceeded`,[roundIds]);
}

// Callers serialize changes with the issue row and scheme and confirm the permission snapshot.
export async function writeApprovalRosters(tx: Transaction, actorId: string | null, changes: readonly RosterChange[]) {
  if (!changes.length) return;
  const {client} = tx;
  // Bind round IDs separately so PostgreSQL can seek into the participant
  // index instead of scanning it for the join against JSON records.
  const {rows: building} = await client.query<{roundId:string}>(`WITH changes AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($1::jsonb) r("roundId" uuid,roster uuid[],removed uuid[],added uuid[])
    ), removed AS (
      UPDATE workflow_approval_people p SET removed_at=clock_timestamp()
      FROM changes c WHERE p.round_id=c."roundId" AND p.round_id=ANY($2::uuid[]) AND p.user_id=ANY(c.removed)
    ), added AS (
      INSERT INTO workflow_approval_people(round_id,user_id)
      SELECT c."roundId",person.id FROM changes c CROSS JOIN unnest(c.added) person(id)
      ON CONFLICT (round_id,user_id) DO UPDATE SET removed_at=NULL,added_xid=excluded.added_xid
    ), projected AS (
      UPDATE workflow_approval_search s SET approver_ids=c.roster FROM changes c WHERE s.round_id=c."roundId"
    )
    SELECT c."roundId" FROM changes c JOIN workflow_approval_rounds r ON r.id=c."roundId" WHERE r.roster_building`,
  [JSON.stringify(changes),changes.map(({roundId}) => roundId)]);
  const partial = new Set(building.map(row => row.roundId));
  const notices = [];
  for (const {issue,roundId,added} of changes) {
    if (!added.length) continue;
    if (partial.has(roundId)) notices.push({reference:roundId,userIds:added});
    else publishApprovalRequest(tx,issue,roundId,actorId);
  }
  if (notices.length) {
    const {enqueueMailNoticeBatch} = await import('../mail');
    await enqueueMailNoticeBatch(client,'workflow.approval.required',notices);
  }
  await recordIssueChangesFrom(tx, actorId, {
    sql: `SELECT item.id AS issue_id,'approvalPeople' AS field,to_jsonb(item.before) AS before,to_jsonb(item.after) AS after
      FROM jsonb_to_recordset($1::jsonb) item(id uuid,before integer,after integer)`,
    values: [JSON.stringify(changes.map(({issue, before, roster}) => ({id: issue.id, before, after: roster.length})))],
  });
}

export async function replaceApprovalPeople(tx: Transaction, issue: ApprovalIssue, roundId: string, actorId: string | null,
  before: string[], ids: string[]) {
  const prior = new Set(before);
  const next = new Set(ids);
  const removed = before.filter(id => !next.has(id));
  const added = ids.filter(id => !prior.has(id));
  if (!removed.length && !added.length) return false;
  await writeApprovalRosters(tx, actorId, [{issue, roundId, before: before.length, roster: ids, removed, added}]);
  return true;
}

export async function validatePresetApprovers(client: IssueConnection, access: AccessService, projectId: string,
  approvers: readonly string[]) {
  if (!approvers.length) return;
  const {rows} = await client.query<{id: string; sysadmin: boolean}>(`SELECT u.id,u.sysadmin FROM users u
    WHERE u.id=ANY($1::uuid[]) AND ${admittedAccount('u')} AND NOT u.service_account ORDER BY u.id`, [approvers]);
  if (rows.length !== approvers.length) return false;
  for (const person of rows) {
    if (!await access.can({...person, sessionId: ''}, 'project.view', {projectId}, client, 'read')) return false;
  }
  return true;
}

export async function cancelApproval(tx: Transaction, issueId: string, actorId: string): Promise<IssueChange[]> {
  const {client} = tx;
  const {rows: [cancelled]} = await client.query<{id: string; project_id: string}>(`
    UPDATE workflow_approval_rounds SET state='cancelled',completed_at=clock_timestamp(),
      completed_xid=pg_current_xact_id(),version=version+1
    WHERE issue_id=$1 AND state='pending' RETURNING id,project_id`, [issueId]);
  if (!cancelled) return [];
  await client.query("UPDATE workflow_approval_search SET state='cancelled' WHERE round_id=$1", [cancelled.id]);
  tx.publish({type: 'workflow.approval.completed', payload: {
    approvalId: cancelled.id, projectId: cancelled.project_id, issueId, actorId, state: 'cancelled',
  }});
  return [{field: 'approvalStatus', before: 'pending', after: 'cancelled'}];
}

export async function openApproval(tx: Transaction, issue: ApprovalIssue, flowId: string,
  step: WorkflowApprovalStep | undefined, actor: Actor, initial: boolean): Promise<IssueChange[]> {
  const {client} = tx;
  const changes = initial ? [] : await cancelApproval(tx, issue.id, actor.id);
  if (!step) return changes;
  if (initial && await pendingApproval(client, issue, flowId, step)) return changes;
  const groups = await approvalSourceGroups(client,issue,step);
  await client.query('UPDATE workflow_approval_rounds SET latest=false WHERE issue_id=$1 AND project_id=$2 AND latest',
    [issue.id, issue.projectId]);
  const {rows: [round]} = await client.query<{id: string}>(`INSERT INTO workflow_approval_rounds
    (project_id,issue_id,workflow_id,status_id,approved_status_id,declined_status_id,name,required_approvals,source_group_ids,
     configuration_version,roster_building,initial_roster_xid)
    SELECT i.project_id,i.id,$4,i.status_id,$5,$6,$7,$8,$9,w.version,true,pg_current_xact_id()
    FROM issues i JOIN workflow_schemes w ON w.project_id=i.project_id
    WHERE i.id=$1 AND i.project_id=$2 AND i.status_id=$3
    RETURNING id`,
  [issue.id, issue.projectId, issue.statusId, flowId, step.approvedStatusId, step.declinedStatusId,
    step.name, step.requiredApprovals ?? null, groups]);
  if (!round) {
    await client.query('DELETE FROM workflow_approval_search WHERE issue_id=$1 AND project_id=$2', [issue.id, issue.projectId]);
    return changes;
  }
  await client.query(`INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
    VALUES($1,$2,$3,'pending','{}') ON CONFLICT (project_id,issue_id) DO UPDATE
    SET round_id=EXCLUDED.round_id,state=EXCLUDED.state,approver_ids=EXCLUDED.approver_ids`,
  [issue.projectId, issue.id, round.id]);
  await queueApprovalRoster(client,issue.projectId,round.id,actor.id);
  publishApprovalRequest(tx,issue,round.id,actor.id);
  changes.push({field: 'approvalStatus', before: null, after: 'pending'});
  return changes;
}

export async function queueApprovalRoster(client: IssueConnection, projectId: string, roundId: string, actorId: string) {
  // A refresh can arrive while a fill owns the job row. The issue transaction
  // marks the round dirty and leaves an existing job in place. Its final step
  // checks that marker under the issue lock before removing the job.
  const {rowCount} = await client.query(`INSERT INTO workflow_approval_roster_fills(id,project_id,actor_id,moves)
    VALUES($1,$2,$3,jsonb_build_array(jsonb_build_object('projectId',$2::uuid,'refresh',true)))
    ON CONFLICT (id) DO NOTHING`,[roundId,projectId,actorId]);
  if (rowCount) wakeWorkOnCommit(client, 'workflow_approval_roster_fills');
}

export async function initializeApprovalPeople(tx: Transaction, round: Pick<ApprovalRoundRow,'id'|'initialXid'>, ids: string[]) {
  const {client} = tx;
  await client.query(`WITH written AS (
    INSERT INTO workflow_approval_people(round_id,user_id,added_xid)
    SELECT $1,id,$3 FROM unnest($2::uuid[]) id
    ON CONFLICT (round_id,user_id) DO UPDATE SET removed_at=NULL,added_xid=excluded.added_xid
    WHERE workflow_approval_people.removed_at IS NOT NULL
  )
  UPDATE workflow_approval_search SET approver_ids=$2 WHERE round_id=$1`,[round.id,ids,round.initialXid]);
  await finishApprovalRosters(tx,[round.id]);
}
