import {ApiError} from '../../core';

// Preserve PostgreSQL's microsecond precision across optimistic writes.
export const issueVersionSql = (timestamp: string) => `extract(epoch FROM ${timestamp})::text`;

export const staleIssueEdit = () =>
  new ApiError(409, 'ISSUE_EDIT_STALE', 'The work item changed. Review its current values and try again.');
