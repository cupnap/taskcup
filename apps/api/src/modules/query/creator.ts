import {backfillReady} from '../../core';

export const issueCreatorBackfill = 'issue-extras.creator';

export function queryCreatorSql() {
  return backfillReady(issueCreatorBackfill) ? 'i.creator_id' : 'coalesce(i.creator_id,i.author_id)';
}
