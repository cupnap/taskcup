import type {Actor, IssueTransition} from '@taskcup/shared';
import {ApiError, type Transaction} from '../../core';
import type {IssueConnection, IssueStatusChanges} from '../issues';
import {approvalGroupVotes} from './approval-sources';
import type {ApprovalRoundRow} from './approval-storage';

export type VoteOutcome = {decline: boolean; approve: boolean};

export async function approvalOutcome(client: IssueConnection, round: Pick<ApprovalRoundRow,'id'|'requiredApprovals'|'groupIds'>) {
  const {rows: [votes]} = await client.query<VoteOutcome>(`
    SELECT coalesce(bool_or(decision='decline'),false) AS decline,
      count(*) FILTER (WHERE decision='approve') >= coalesce($2::integer,greatest(count(*),1)) AS approve
    FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL`, [round.id, round.requiredApprovals]);
  if (votes!.approve && round.groupIds.length && round.requiredApprovals) {
    const {approved} = await approvalGroupVotes(client, round.id, round.groupIds, round.requiredApprovals);
    return {...votes!, approve: approved};
  }
  return votes!;
}

export async function finishApprovalRound(tx: Transaction, statuses: IssueStatusChanges, actor: Actor,
  issue: Parameters<IssueStatusChanges['applyWorkflowOutcome']>[1], roundId: string, outcome: VoteOutcome,
  destination: IssueTransition | undefined) {
  if (!destination) throw new ApiError(409, 'APPROVAL_STALE', 'This approval has changed. Reload the work item.');
  const state = outcome.decline ? 'declined' : 'approved';
  const {rows: [closed]} = await tx.client.query<{completedAt: Date}>(`
    UPDATE workflow_approval_rounds SET state=$2,completed_at=clock_timestamp(),completed_xid=pg_current_xact_id(),version=version+1
    WHERE id=$1 RETURNING completed_at AS "completedAt"`, [roundId, state]);
  await tx.client.query('UPDATE workflow_approval_search SET state=$2 WHERE round_id=$1', [roundId, state]);
  tx.publish({type: 'workflow.approval.completed', payload: {approvalId: roundId, issueId: issue.id, projectId: issue.projectId,
    actorId: actor.id, state}});
  await statuses.record(tx, issue, actor, [
    {field: 'approvalStatus', before: 'pending', after: state},
    ...await statuses.applyWorkflowOutcome(tx, issue, destination, actor, roundId),
  ]);
  return {state, completedAt: closed!.completedAt} as const;
}
