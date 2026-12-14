import {ApiError} from '../../core';
import type {CategoryOption} from '@taskcup/shared';
import type {IssueConnection} from '../issues';

export const retiringCategory = () => new ApiError(409, 'CATEGORY_RETIRING', 'This category is being removed');
export const staleCategory = () => new ApiError(409, 'CATEGORY_STALE', 'The category changed. Refresh and try again.');

export async function currentCategories(client: IssueConnection, issues: readonly string[]) {
  const {rows} = await client.query<CategoryOption & {issueId: string}>(
    `SELECT l.issue_id AS "issueId",c.id,c.name,c.color
     FROM issue_categories l JOIN project_issue_categories c ON c.id=l.category_id
     WHERE l.issue_id=ANY($1::uuid[])`, [issues],
  );
  return new Map(rows.map(({issueId, ...option}) => [issueId, option]));
}
