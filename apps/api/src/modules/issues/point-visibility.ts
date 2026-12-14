import type {Actor} from '@taskcup/shared';
import type {AccessService} from '../../core';

export function pointVisibility(
  access: AccessService, actor: Actor, issueId: string, projectId: string | null,
  includeDeleted = false, includeArchived = false,
) {
  const visible = access.visibleIssueSelection(actor, includeDeleted || includeArchived, true);
  const id = '$' + (visible.values.length + 1);
  const project = '$' + (visible.values.length + 2);
  return {
    id, project,
    source: `WITH selected_issues AS MATERIALIZED (SELECT * FROM issues WHERE id=${id})`,
    visible: `SELECT 1 FROM (${visible.sql}) i WHERE true
      ${projectId ? 'AND i.project_id=' + project : ''}
      ${includeArchived && !includeDeleted ? 'AND i.deleted_at IS NULL' : ''}`,
    values: projectId ? [...visible.values, issueId, projectId] : [...visible.values, issueId],
  };
}
