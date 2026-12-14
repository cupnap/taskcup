import type {Action, WorkflowPrincipal} from '@taskcup/shared';

export function workflowPrincipalToken(principal: WorkflowPrincipal) {
  return 'id' in principal ? principal.kind + ':' + principal.id : principal.kind;
}

export const workflowLeadSql = (person: string, lead: string) =>
  `CASE WHEN ${person}=${lead} THEN ARRAY['lead'] ELSE '{}'::text[] END`;

const editActions = [
  'issue.create', 'issue.edit', 'issue.assign', 'issue.attach', 'permissions.security', 'board.rank', 'issue-extras.flag',
  'comment.edit.own', 'comment.edit.any', 'worklog.add', 'worklog.edit.own', 'worklog.edit.any', 'worklog.delete.own', 'worklog.delete.any',
] as const satisfies readonly Action[];
const editActionsSql = 'ARRAY[' + editActions.map(action => "'" + action + "'").join(',') + ']';

export function workflowPermissionSql(properties: string, action: string, tokens: string, transitionScreen = false) {
  const editable = transitionScreen ? '' : `((${properties}->>'editable') IS DISTINCT FROM 'false'
      OR ${action}<>ALL(${editActionsSql})) AND `;
  return `(${properties} IS NULL OR (
    ${editable}NOT EXISTS (
      SELECT FROM jsonb_array_elements(${properties}->'permissions') restriction
      WHERE restriction->>'action'=${action}
        AND NOT EXISTS (
          SELECT FROM jsonb_array_elements(restriction->'allow') principal
          WHERE (CASE WHEN principal ? 'id' THEN (principal->>'kind') || ':' || (principal->>'id')
                ELSE principal->>'kind' END)=ANY(${tokens})
        )
    )
  ))`;
}
