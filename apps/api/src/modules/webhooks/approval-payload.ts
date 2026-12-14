import type {WebhookObject} from '@taskcup/shared';
import type {PublicEventReference} from './payload';

type IssueObject = Extract<WebhookObject,{kind:'issue'}>;

export function addWebhookApprovals(byIssue: ReadonlyMap<string, IssueObject>, job: PublicEventReference) {
  if (job.event_type !== 'workflow.approval.required' && job.event_type !== 'workflow.approval.completed') return;
  for (const {issueId, approvalId, approvalState} of job.targets) {
    const issue = issueId && byIssue.get(issueId);
    if (issue && approvalId)
      (issue.approvals ??= []).push({id: approvalId, state: approvalState ?? 'pending'});
  }
}
