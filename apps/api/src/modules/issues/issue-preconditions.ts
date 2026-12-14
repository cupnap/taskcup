import type {Actor,IssuePatch} from '@taskcup/shared';
import {ApiError,type AccessService,type Transaction} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';
import {staleIssueEdit} from './version';
import type {FoundIssue} from './reader';

export async function checkIssuePreconditions(access:AccessService,client:Transaction['client'],actor:Actor,issue:FoundIssue,
  patch:IssuePatch,expected:IssuePatch['expected'],expectedStatusId:IssuePatch['expectedStatusId']) {
  const {id,projectId} = issue;
  if (expectedStatusId !== undefined) {
    await access.requireProject(actor,'issue.transition',projectId,client,id);
    await requireLiveMutationToken(client,actor,projectId);
    if (expectedStatusId !== issue.statusId)
      throw new ApiError(409,'ISSUE_STATUS_STALE','Issue status changed. Reload the issue before transitioning.');
  }
  if (expected && expected.version !== issue.version) {
    // Check only after the caller has permission for the submitted edit.
    const action = patch.statusId !== undefined ? 'issue.transition'
      : patch.assigneeId !== undefined ? 'issue.assign' : 'issue.edit';
    await access.requireProject(actor, action, projectId, client, id);
    throw staleIssueEdit();
  }
}
