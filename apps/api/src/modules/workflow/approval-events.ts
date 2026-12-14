import type {Transaction} from '../../core';
import {systemActorId} from '../../core/system-actor';
import type {ApprovalIssue} from './approval-storage';

export function publishApprovalRequest(tx: Transaction, issue: ApprovalIssue, roundId: string, actorId: string | null) {
  tx.publish({type: 'workflow.approval.required', payload: {
    approvalId: roundId, projectId: issue.projectId, issueId: issue.id, actorId: actorId ?? systemActorId,
  }});
}
