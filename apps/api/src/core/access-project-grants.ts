import {actions, actionRules, tokenAllows, type Action, type Actor} from '@taskcup/shared';
import {activeIssuePrincipal, hasContextualIssue, projectPermission, projectPermissionSubjects} from './issue-visibility-sql';

export type AccessIntent = 'action' | 'read' | 'write';

export const projectReadActions = new Set<Action>([
  'project.view', 'project.settings.view', 'project.members.view',
  'issue.view', 'board.view', 'report.view', 'vcs.view', 'components.view', 'issue-extras.watchers.view',
]);

export const readActionsSql = 'ARRAY[' + [...projectReadActions].map(action => "'" + action + "'").join(',') + ']';
export const restoreAllowed = (subjects: string) => `${subjects} && ARRAY['role:admin','sysadmin']`;

export const productAdminProjectActions = new Set<Action>([
  'project.view', 'project.settings.view', 'project.members.view', 'project.members.manage',
  'project.update', 'project.restore', 'permissions.manage', 'permissions.security',
  'workflow.manage', 'customfields.manage', 'issue-config.project.manage', 'notification.manage',
]);

export const productAdministrator = (actor: Actor) =>
  !actor.guest && !actor.token?.pluginKey && actor.directoryActions?.includes('permission-directory.product.admin');
export function requiresActiveProject(action: Action, intent: AccessIntent) {
  return action !== 'project.restore' &&
    (intent === 'write' || (intent === 'action' && actionRules[action].scope === 'project' && !projectReadActions.has(action)));
}

export function projectGrants(actor: Actor, action: Action, intent: 'action' | 'read', catalogue: boolean,
  requireContextualIssue: boolean, required?: readonly Action[], candidates?: string) {
  const admin = "($2::jsonb->>'admin')::boolean";
  const contextualGrant = requireContextualIssue ? hasContextualIssue('p.id', 'r.principals', '$1', admin)
    : `(r.principals && ARRAY['author','assignee'] AND ${activeIssuePrincipal('$1')})`;
  const subset = required && new Set([action, ...required]);
  const restricted = actor.token || actor.anonymous || subset;
  const allows = (value: Action) => (!subset || subset.has(value)) && tokenAllows(actor, value);
  const extraActions = productAdministrator(actor) ? [...productAdminProjectActions].filter(allows) : [];
  const augmentedActions = extraActions.length
    ? `coalesce(array_agg(r.action) FILTER (WHERE r.action NOT IN
        (SELECT jsonb_array_elements_text($2::jsonb->'extraActions'))),ARRAY[]::text[])
      || ARRAY(SELECT jsonb_array_elements_text($2::jsonb->'extraActions'))`
    : "array_agg(r.action ORDER BY array_position(ARRAY(SELECT jsonb_array_elements_text($2::jsonb->'order')), r.action))";
  const canRestore = extraActions.includes('project.restore') ? 'TRUE'
    : tokenAllows(actor, 'project.restore') ? restoreAllowed('subjects.tokens') : 'FALSE';
  const activeFilter = requiresActiveProject(action, intent) ? ' AND NOT p.archived' : '';
  const restoreScope = intent === 'read'
    ? `(${canRestore} OR 'project.update'=ANY(rights.actions))`
    : `(p.archived AND ${canRestore})`;
  const granted = action === 'project.restore'
    ? `$3::text='project.restore' AND ${restoreScope}`
    : `$3=ANY(rights.actions)${activeFilter}`;
  const pluginProjects = actor.token?.pluginProjectIds;
  const pluginScope = pluginProjects ? " AND p.id IN (SELECT jsonb_array_elements_text($2::jsonb->'pluginProjects')::uuid)" : '';
  const readProject = actor.readProjectId ? " AND p.id=($2::jsonb->>'readProjectId')::uuid" : '';
  const actionAllowed = "$3=ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb->'order')))";
  const projectIds = candidates ? `ARRAY(${candidates})`
    : actor.readProjectId ? "ARRAY[($2::jsonb->>'readProjectId')::uuid]"
    : pluginProjects ? "ARRAY(SELECT jsonb_array_elements_text($2::jsonb->'pluginProjects')::uuid)" : undefined;
  const subjects = candidates || (action !== 'project.restore' && !extraActions.includes(action))
    ? projectPermissionSubjects('$1',admin,'$3',action==='issue.view',projectIds) : undefined;
  // Restore and directory administrators can have access independent of the
  // selected action's rule in the scheme.
  const catalogueFallback = catalogue && !subjects;
  const bulkSubjects = catalogueFallback ? `WITH catalogue_actor AS MATERIALIZED (
      SELECT base_project_permission_subjects($1,NULL,${admin}) AS tokens,
        u.service_account OR u.anonymous_author OR g.user_id IS NOT NULL AS contextual
      FROM users u LEFT JOIN policy_guests g ON g.user_id=u.id WHERE u.id=$1
    ), catalogue_roles AS MATERIALIZED (
      SELECT project_id,array_agg(principal) AS tokens FROM (
        SELECT project_id,'role:'||role AS principal FROM project_members WHERE user_id=$1
        UNION SELECT project_id,'role:'||role_id FROM permission_assignments WHERE user_id=$1
        UNION SELECT project_id,'role:'||role_id FROM permission_assignments JOIN permission_effective_groups($1) USING(group_id)
      ) held GROUP BY project_id
    ) ` : '';
  const projectSource = subjects ? `projects p
    JOIN ${subjects} project_subjects ON project_subjects.project_id=p.id` : 'projects p';
  const subjectSelection = subjects ? 'project_subjects.tokens' : catalogueFallback ? `CASE WHEN account.contextual THEN permission_subjects($1,p.id,${admin})
    WHEN 'authenticated'=ANY(account.tokens) THEN project_management_subjects(
      account.tokens || coalesce(roster.tokens,'{}'::text[]),p.management,p.access_mode,true)
    ELSE account.tokens END` : `permission_subjects($1,p.id,${admin})`;
  const projectSubjects = catalogueFallback ? 'CROSS JOIN catalogue_actor account LEFT JOIN catalogue_roles roster ON roster.project_id=p.id' : '';
  const grantedSubjects = subjects || catalogueFallback ? `r.principals && (${subjectSelection})` : projectPermission('$1',admin);
  const idsSql = action === 'project.restore' || candidates ? undefined : `${bulkSubjects}SELECT p.id FROM ${projectSource} ${projectSubjects}
    WHERE p.trashed_at IS NULL${activeFilter}${pluginScope}${readProject} AND (
      $3=ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb->'extraActions'))) OR
      ${actionAllowed} AND EXISTS (
        SELECT FROM project_permission_rules r WHERE r.scheme_id=p.permission_scheme_id AND r.action=$3
        AND (${grantedSubjects}${action === 'issue.view' ? ' OR ' + contextualGrant : ''})
      )
    )`;
  return {
    idsSql,
    sql: `${bulkSubjects}SELECT p.id,CASE WHEN p.management='team' THEN
        CASE WHEN 'role:admin'=ANY(subjects.tokens) THEN 'admin'
          WHEN 'role:member'=ANY(subjects.tokens) THEN 'member'
          WHEN 'role:viewer'=ANY(subjects.tokens) THEN 'viewer' END
        ELSE m.role END AS role,CASE WHEN p.archived THEN
        ARRAY(SELECT a FROM unnest(rights.actions) a WHERE a=ANY(${readActionsSql}))
        || CASE WHEN ${canRestore} THEN ARRAY['project.restore'] ELSE '{}'::text[] END
      ELSE rights.actions END AS actions,
      CASE WHEN p.archived THEN rights.actions END AS "readActions" FROM ${projectSource}
        LEFT JOIN project_members m ON m.project_id=p.id AND m.user_id=$1
      ${projectSubjects}
      CROSS JOIN LATERAL (
        SELECT ${subjectSelection} AS tokens OFFSET 0
      ) subjects
      CROSS JOIN LATERAL (
        SELECT ${augmentedActions} AS actions
        FROM project_permission_rules r WHERE r.scheme_id=p.permission_scheme_id
          ${restricted ? "AND r.action IN (SELECT jsonb_array_elements_text($2::jsonb->'order'))" : ''} AND (
          r.principals && subjects.tokens OR (r.action='issue.view' AND ${contextualGrant}))
        ) rights WHERE p.trashed_at IS NULL AND ${granted}${pluginScope}
        ${actor.readProjectId ? "AND p.id=($2::jsonb->>'readProjectId')::uuid" : ''}`,
    values: [
      actor.id,
      JSON.stringify({ admin: actor.sysadmin, pluginProjects, extraActions, readProjectId:actor.readProjectId, order: restricted ? actions.filter(allows) : actions }),
      action,
    ],
  };
}
