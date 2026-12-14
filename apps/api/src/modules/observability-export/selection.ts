import type { Actor } from '@taskcup/shared';
import type { AccessService } from '../../core';

export function exportVisibility(access: AccessService, actor: Actor, issueIds: string[], projectIds: string[]) {
  const visible = access.visibleIssues(actor);
  const values = [...visible.values,issueIds,projectIds];
  const issueWindow = `$${values.length-1}::uuid[]`;
  return {
    from:`FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id`,
    where:`WHERE i.id=ANY(${issueWindow}) AND NOT p.archived
      AND (cardinality($${values.length}::uuid[])=0 OR i.project_id=ANY($${values.length}::uuid[]))
      AND i.project_id NOT IN (SELECT policy_blocked_projects('export'))`,
    values,issueWindow,
  };
}
