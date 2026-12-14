import type {Actor} from '@taskcup/shared';

export const projectIssuesPublished = (id: string) =>
  `${id} NOT IN (SELECT project_id FROM site_export_project_import_workspace)`;

export const projectPermission = (user: string, admin: string) =>
  `r.principals && permission_subjects(${user},p.id,${admin})`;
export const projectPermissionSubjects = (user: string, admin: string, action: string,
  contextual: boolean, projects?: string) =>
  `permission_subjects_for_projects(${user},${projects ??
    `permission_project_candidates(${user},${admin},${action},${contextual})`},${admin})`;
export const activeIssuePrincipal = (user: string, project = 'p.id', liveProject = 'p.trashed_at IS NULL') =>
  `EXISTS (SELECT 1 FROM users subject WHERE subject.id=${user} AND subject.active
    AND (${liveProject}) AND directory_product_allowed(subject)
    AND NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=subject.id AND g.project_id<>${project})
    AND (NOT subject.service_account OR service_account_in_project(${user},${project})))`;

type IssueProjectScope = {project?: string; projectIds?: string; checkProjectFirst?: boolean; permissionProjects?: string};
export type IssueProjectScan = {permissionProjects: string; predicate: string};
export type IssueMatchingScan = {includeArchived?: boolean; orderBy?: string; permissionProjects?: string; partitionProjects?: string};

// Each IN subquery can build a lookup set once, so the page still uses the issue order index.
// The compact document-issue projection supports these same visibility columns.
export function issueVisibilityFilter(user: string, admin: string, viewAction: string, includeDeleted = false, heap?: string,
  populatedProjects = false, lookup = false, {project, projectIds, checkProjectFirst, permissionProjects}: IssueProjectScope = {}) {
  const activePrincipal = activeIssuePrincipal(user);
  const projectLimit = (column: string) => project ? ` AND ${column}=${project}`
    : projectIds ? ` AND ${column}=ANY(${projectIds})` : '';
  const grantLimit = (column: string) => permissionProjects ? ` AND ${column}=ANY(${permissionProjects})` : projectLimit(column);
  const projectMatch = lookup ? ' AND p.id=i.project_id' : '';
  const levelMatch = lookup ? ' AND l.id=i.security_level_id' : '';
  // An unfinished import can stop a project scan. An ID lookup can skip this
  // check entirely when its candidate set is empty.
  const projectScan = checkProjectFirst ? project : undefined;
  const groupedProjects = permissionProjects && !project;
  const published = projectScan
    ? `NOT EXISTS (SELECT FROM site_export_project_import_workspace WHERE project_id=${projectScan})`
    : projectIssuesPublished('i.project_id');
  const live = heap
    ? `CASE WHEN ${heap}::boolean THEN CASE WHEN i.deleted_at IS NULL THEN true ELSE false END ELSE i.deleted_at IS NULL END`
    : 'i.deleted_at IS NULL';
  const permission = groupedProjects ? 'r.principals && subject.tokens' : projectScan
    ? `r.principals && (SELECT permission_subjects(${user},${projectScan},${admin}))`
    : projectPermission(user,admin);
  // For a handful of projects the permission set is cheaper than scanning
  // the issue projection. On larger sites prune empty projects in one pass.
  const projectGrant = populatedProjects ? `CASE WHEN (
    CASE WHEN (SELECT count(*)<=16 FROM projects) THEN true ELSE p.id IN (
      SELECT DISTINCT candidate.project_id FROM query_document_issue_rows candidate
      WHERE candidate.deleted_at IS NULL AND candidate.archived_at IS NULL
    ) END
  ) THEN ${permission} ELSE false END` : permission;
  // A caller that already holds the project list reuses one grant set for it.
  const acrossProjects = !project && !lookup && !permissionProjects;
  const subjects = (contextual: boolean) => projectPermissionSubjects(user,admin,viewAction,contextual,projectIds);
  const generalGrant = acrossProjects ? `i.project_id IN (
      SELECT p.id FROM ${subjects(false)} subject JOIN projects p ON p.id=subject.project_id
      JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action=${viewAction}
      WHERE r.principals && subject.tokens
    )` : undefined;
  const levels = acrossProjects ? `SELECT level.id FROM ${subjects(true)} subject
    CROSS JOIN LATERAL (
      SELECT l.id FROM permission_levels l WHERE l.project_id=subject.project_id AND l.principals && subject.tokens OFFSET 0
    ) level` : `SELECT l.id FROM permission_levels l
      WHERE l.principals && permission_subjects(${user},l.project_id,${admin})${grantLimit('l.project_id')}${levelMatch}`;
  const granted = (principal: string, useGroupedProjects = false) => {
    const subjects = useGroupedProjects ? ' JOIN issue_grant_subjects subject ON subject.project_id=p.id' : '';
    const sql = `SELECT p.id FROM projects p${subjects} JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
        WHERE r.action=${viewAction}${grantLimit('p.id')} AND ${principal}${projectMatch}`;
    return project && !permissionProjects ? `EXISTS (${sql})` : `i.project_id IN (${sql})`;
  };
  return `${includeDeleted ? 'TRUE' : live + ' AND i.archived_at IS NULL'}${projectLimit('i.project_id')}
      AND ${published}
      AND (i.security_level_id IS NULL OR i.security_level_id IN (${levels}))
      AND (${generalGrant ?? granted(projectGrant, Boolean(groupedProjects))}
        OR (i.author_id=${user} AND ${granted("r.principals && ARRAY['author'] AND " + activePrincipal)})
        OR (i.assignee_id=${user} AND ${granted("r.principals && ARRAY['assignee'] AND " + activePrincipal)}))`;
}

export function issueRows(user: string, admin: string, viewAction: string, includeDeleted = false, source = 'issues',
  heap?: string, populatedProjects = false, scope: IssueProjectScope = {}, predicate?: string) {
  const visible = issueVisibilityFilter(user, admin, viewAction, includeDeleted, heap, populatedProjects, false, scope);
  const subjects = scope.permissionProjects && !scope.project ? `WITH issue_grant_subjects AS MATERIALIZED (
      SELECT * FROM permission_subjects_for_projects(${user},${scope.permissionProjects},${admin})
    ) ` : '';
  return `${subjects}SELECT i.* FROM ${source} i WHERE ${predicate ? `CASE WHEN (${predicate}) THEN (${visible}) ELSE false END` : visible}`;
}


export function hasContextualIssue(project: string, principals: string, user: string, admin: string) {
  const related = `(i.author_id=${user} AND 'author'=ANY(${principals}))
    OR (i.assignee_id=${user} AND 'assignee'=ANY(${principals}))`;
  const visible = issueVisibilityFilter(user, admin, "'issue.view'");
  // An unmatched actor can look rarer than its project in fresh statistics.
  // Seek pages by project and number before testing the relationship and visibility.
  return `CASE WHEN ${principals} && ARRAY['author','assignee'] THEN EXISTS (
    WITH RECURSIVE issue_pages(last_number,allowed) AS (
      SELECT 0,false
      UNION ALL
      SELECT next.last_number,next.allowed FROM issue_pages previous
      CROSS JOIN LATERAL (
        SELECT max(i.number) AS last_number,
          bool_or(CASE WHEN ${related} THEN (${visible}) IS TRUE ELSE false END) AS allowed
        FROM (
          SELECT number,project_id,author_id,assignee_id,deleted_at,archived_at,security_level_id
          FROM issues WHERE project_id=${project} AND number>previous.last_number
          ORDER BY number LIMIT 256
        ) i
      ) next WHERE NOT previous.allowed AND next.last_number IS NOT NULL
    )
    SELECT FROM issue_pages WHERE allowed
  ) ELSE false END`;
}

export function issueVisibilityScope(actor: Pick<Actor, 'id' | 'sysadmin'>, includeDeleted = false, heap?: boolean, rowSource: 'issues' | 'query_document_issue_rows' = 'issues', populatedProjects = false) {
  const scan = heap === undefined || includeDeleted ? [] : [heap];
  const rows = (source: string, scope: IssueProjectScope = {}, predicate?: string, preferFullIndex = false) =>
    issueRows('$1', '$2', '$3', includeDeleted, source, preferFullIndex ? 'true' : scan.length ? '$4' : undefined,
      populatedProjects && !scope.project && !scope.permissionProjects, scope, predicate);
  const projectMatch = (projectId?: string) => projectId ? ' AND project_id='+projectId : '';
  function forMatchingRows(predicate: string, projectId?: string, scan?: IssueMatchingScan) {
    const seek = (project?: string) => `SELECT i.* FROM ${rowSource} i WHERE (${predicate})${project ? ' AND i.project_id='+project : ''}
      ${includeDeleted ? '' : ' AND i.deleted_at IS NULL'}
      ${includeDeleted || scan?.includeArchived ? '' : ' AND i.archived_at IS NULL'}
      ${scan?.orderBy ? ' ORDER BY ' + scan.orderBy : ''} OFFSET 0`;
    if (scan?.partitionProjects) {
      // Seek the date window in each project, then apply one grant set to the combined candidates.
      const projects = scan.partitionProjects;
      return rows(`(SELECT matched.* FROM unnest(${projects}::uuid[]) matching_project(id)
        CROSS JOIN LATERAL (${seek('matching_project.id')}) matched)`, {permissionProjects: projects});
    }
    return rows('(' + seek(projectId) + ')',
      {project:projectId, checkProjectFirst:Boolean(projectId), permissionProjects:scan?.permissionProjects});
  }
  const projectScope = (ids?: string) => `SELECT p.id FROM ${projectPermissionSubjects('$1','$2','$3',true,ids)} subject
    JOIN projects p ON p.id=subject.project_id JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
    WHERE r.action=$3 AND (r.principals && subject.tokens OR
      (r.principals && ARRAY['author','assignee'] AND ${activeIssuePrincipal('$1')}))`;
  return {
    sql: rows(rowSource),
    // Apply the same permissions after the ID lookup. In a stale plan the
    // lifecycle and project indexes can otherwise outrank the primary key.
    byIssueIds: (ids: string, projectId?: string, pointLookups = false) => rows(
      pointLookups ? `(SELECT issue.* FROM (SELECT DISTINCT unnest(${ids}) AS id) ids
        CROSS JOIN LATERAL (SELECT * FROM ${rowSource} WHERE id=ids.id${projectMatch(projectId)} LIMIT 1) issue)`
        : '(SELECT * FROM ' + rowSource + ' WHERE id=ANY(' + ids + ')' + projectMatch(projectId) + ' OFFSET 0)',
      {project:projectId}),
    projectCandidates: (projectId: string, ids: string) => rows(
      `(SELECT * FROM ${rowSource} WHERE project_id=${projectId}
        AND id IN (SELECT unnest(${ids})) OFFSET 0)`, {project:projectId}),
    forProject: (projectId: string, preferFullIndex?: boolean, bounded?: IssueProjectScan) =>
      rows(rowSource, {project:projectId, checkProjectFirst:!bounded, permissionProjects:bounded?.permissionProjects},
        bounded?.predicate, preferFullIndex),
    forProjects: (ids: string) => `SELECT i.* FROM ${rowSource} i WHERE ${
      issueVisibilityFilter('$1', '$2', '$3', includeDeleted, 'true', false, false, {projectIds:ids})}`,
    forMatchingRows,
    sqlInProjects: (ids: string) => rows(rowSource,{projectIds:ids}),
    rowsMatching: (predicate: string) => rows(rowSource, undefined, predicate),
    values: [actor.id, actor.sysadmin, 'issue.view', ...scan],
    // A project can contain readable issues through a general grant or an
    // issue-specific author/assignee grant. The row scope still checks both
    // the relationship and the issue's security level.
    projectSql: projectScope(),
    projectSqlInProjects: projectScope,
  };
}
