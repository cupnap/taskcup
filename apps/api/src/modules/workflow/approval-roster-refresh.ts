import type {AccessService,Transaction} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import {approvalOutcome} from './approval-outcome';
import type {PublishedApprovals} from './approval-publication-roster';
import {approvalCandidates,approvalRosterCandidates} from './approval-sources';
import {activeApprovalPeople,eligibleApprovers,finishApprovalRosters,initializeApprovalPeople,parkApprovalRounds,
  replaceApprovalPeople,roundColumns,type ApprovalRoundRow} from './approval-storage';
import type {WorkflowApprovals} from './approvals';
import {selectWorkflow} from './policy';

export async function refreshApprovalRoster(tx: Transaction, access: AccessService, approvals: WorkflowApprovals,
  state: PublishedApprovals, projectId: string, id: string, actorId: string) {
  const {client} = tx;
  const {rows:[issue]} = await client.query<{id:string;projectId:string;statusId:string;typeId:string;version:string;archived:boolean}>(`
    SELECT i.id,i.project_id AS "projectId",i.type_id AS "typeId",i.status_id AS "statusId",
      i.xmin::text AS version,i.archived_at IS NOT NULL OR i.deleted_at IS NOT NULL AS archived
    FROM workflow_approval_rounds r CROSS JOIN LATERAL (
      SELECT id,project_id,type_id,status_id,xmin,archived_at,deleted_at FROM issues
      WHERE id=r.issue_id LIMIT 1
    ) i WHERE r.id=$1 AND r.project_id=$2 AND i.project_id=r.project_id`,[id,projectId]);
  if (!issue) return;
  const {rows:[round]} = await client.query<ApprovalRoundRow & {rowVersion:string}>(`
    SELECT ${roundColumns},r.xmin::text AS "rowVersion" FROM workflow_approval_rounds r
    WHERE r.id=$1 AND r.state='pending' AND r.status_id=$2`,[id,issue.statusId]);
  if (!round || (!round.initialRoster && !round.refreshPending)) return;
  if (issue.archived) throw Object.assign(Error('Approval work item is inactive'),{code:'55P03'});
  const flow = selectWorkflow(state.live,issue.typeId);
  const step = flow.approvals?.find(candidate=>candidate.statusId===issue.statusId);
  if (!step || flow.id!==round.workflowId ||
      round.configurationVersion < (state.revisions[issue.typeId+'/'+issue.statusId] ?? 0)) {
    await lockRosterInputs(client,issue,round);
    await client.query(`UPDATE workflow_approval_rounds SET roster_refresh_pending=false,source_refresh_pending=false,roster_refresh_actor_id=NULL
      WHERE id=$1`,[id]);
    return;
  }

  const before = round.initialRoster ? [] : await activeApprovalPeople(client,id);
  const chosen = round.initialRoster || round.refreshSource || round.groupIds.length
    ? await approvalCandidates(client,access,issue,step,round.manuallyExcludedGroupUsers) : undefined;
  const candidates = chosen?.unknown && !round.initialRoster && !round.refreshSource ? undefined : chosen;
  const eligible = candidates ? (candidates.checked ? candidates.userIds :
    await eligibleApprovers(client,access,issue,candidates.userIds,candidates.groupIds.length>0)) :
    await approvalRosterCandidates(client,access,issue,step,[],before);
  await lockRosterInputs(client,issue,round);
  if (candidates?.exceeded) {
    await parkApprovalRounds(client,[id]);
    await client.query(`UPDATE workflow_approval_rounds SET
      roster_refresh_pending=false,source_refresh_pending=false,roster_refresh_actor_id=NULL WHERE id=$1`,[id]);
    return;
  }
  if (round.initialRoster) {
    await initializeApprovalPeople(tx,round,eligible);
    return;
  }

  const changed = await replaceApprovalPeople(tx,issue,id,round.refreshActorId ?? actorId,before,eligible);
  if (changed || round.refreshSource || round.approverLimitExceeded)
    await client.query(`UPDATE workflow_approval_rounds SET version=version+1,approver_limit_exceeded=false WHERE id=$1`,[id]);
  await finishApprovalRosters(tx,[id]);
  if (!changed && !round.refreshSource && !round.approverLimitExceeded) return;
  const outcome = await approvalOutcome(client,round);
  if (!outcome.approve && !outcome.decline) return;
  const {rows:[editor]} = await client.query<{id:string;sysadmin:boolean}>(`
    SELECT u.id,u.sysadmin FROM users u WHERE u.id=$1 AND ${admittedAccount('u')}`,[round.refreshActorId ?? actorId]);
  if (editor && await access.can({...editor,sessionId:''},'issue.view',{issueId:issue.id,projectId},client,'read'))
    return approvals.completeAutomaticOutcome(tx,round,editor,outcome.decline);
  // If the original editor lost admission while queued, an eligible recorded
  // decision can still authorize the automatic transition.
  const {rows:[voter]} = await client.query<{id:string;sysadmin:boolean}>(`
    SELECT u.id,u.sysadmin FROM workflow_approval_people p JOIN users u ON u.id=p.user_id
    WHERE p.round_id=$1 AND p.removed_at IS NULL AND p.decision=$2 ORDER BY p.decided_at DESC LIMIT 1`,
  [id,outcome.decline ? 'decline' : 'approve']);
  if (voter) await approvals.completeAutomaticOutcome(tx,round,voter,outcome.decline);
}

async function lockRosterInputs(client: Transaction['client'], issue: {id:string;version:string},
  round: {id:string;rowVersion:string}) {
  // Claim the issue only after computing the roster. A foreground write may
  // already own it and need the job row, so retry rather than queue behind it.
  const locked = await client.query('SELECT FROM issues WHERE id=$1 AND xmin::text=$2 FOR NO KEY UPDATE NOWAIT',
    [issue.id,issue.version]);
  if (!locked.rowCount || !(await client.query('SELECT FROM workflow_approval_rounds WHERE id=$1 AND xmin::text=$2',
    [round.id,round.rowVersion])).rowCount)
    throw Object.assign(Error('Approval roster inputs changed'),{code:'40001'});
}
