import type { Actor } from '@taskcup/shared';
import type { AccessService } from './access';
import { compactIssueRowsBackfill } from './backfills';
import { backfillReady } from './backfill-readiness';
import type {issueVisibilityScope} from './issue-visibility-sql';

type IssueVisibilityScope = {
  sql: string; values: unknown[]; projectSql?: string;
  byIssueIds?: (ids: string, projectId?: string, pointLookups?: boolean) => string;
  forProject?: ReturnType<typeof issueVisibilityScope>['forProject'];
  forProjects?: (ids: string) => string;
  sqlInProjects?: (ids: string) => string;
  projectSqlInProjects?: (ids: string) => string;
  projectCandidates?: (projectId: string, ids: string) => string;
  rowsMatching?: (predicate: string) => string;
  forMatchingRows?: ReturnType<typeof issueVisibilityScope>['forMatchingRows'];
};
// Issue visibility is applied in SQL before filtering, paging or returning any issue data.
export function defaultIssueVisibility(
  access: AccessService,
  actor: Actor,
  includeDeleted = false,
): IssueVisibilityScope {
  return access.defaultVisibleIssues(actor, includeDeleted);
}

type IssueVisibility = typeof defaultIssueVisibility;
export let visibility = defaultIssueVisibility;
export const customIssueVisibility = () => visibility !== defaultIssueVisibility;

export function registerIssueVisibility(policy: IssueVisibility) {
  if (visibility !== defaultIssueVisibility)
    throw new Error('Issue visibility already registered');
  visibility = policy;
  return () => {
    if (visibility === policy) visibility = defaultIssueVisibility;
  };
}

// Keep the columns of the first scope while requiring the same ID in the second.
export function intersectReadScopes(left:{sql:string;values:readonly unknown[]},right:{sql:string;values:readonly unknown[]}) {
  const shifted=right.sql.replace(/\$(\d+)/g,(_,n:string)=>'$'+(left.values.length+Number(n)));
  return {sql:`SELECT l.* FROM (${left.sql}) l WHERE l.id IN (SELECT r.id FROM (${shifted}) r)`,
    values:[...left.values,...right.values]};
}

export function visibleIssues(
  access: AccessService,
  actor: Actor,
  includeDeleted = false,
  heap?: boolean,
) {
  const visible = heap !== undefined && visibility === defaultIssueVisibility
    ? access.defaultVisibleIssues(actor, includeDeleted, heap)
    : visibility(access, actor, includeDeleted);
  return constrainIssueReadScope(actor, visible);
}

export function visibleSearchIssues(access: AccessService, actor: Actor, heap?: boolean) {
  return visibility === defaultIssueVisibility
    ? constrainIssueReadScope(actor, access.defaultVisibleIssues(actor,false,heap,'issues',true))
    : visibleIssues(access,actor,false,heap);
}

// A project bound is only safe for the default issue policy. Search still checks each matched issue.
export function candidateIssueProjects(access: AccessService, actor: Actor) {
  if (visibility === defaultIssueVisibility) return access.accessibleProjects(actor,'issue.view','read');
}

export function visibleDocumentIssueRows(access: AccessService, actor: Actor, heap?: boolean) {
  if (visibility !== defaultIssueVisibility || !backfillReady(compactIssueRowsBackfill)) return;
  return constrainIssueReadScope(actor, access.defaultVisibleIssues(actor, false, heap, 'query_document_issue_rows', true));
}

export function constrainIssueReadScope(actor: Actor, visible: ReturnType<IssueVisibility>): IssueVisibilityScope {
  let projects = actor.token?.pluginProjectIds;
  if (actor.readProjectId) {
    const published = actor.readProjectId;
    projects = projects ? projects.filter(project => project === published) : [published];
  }
  const projectIds = '$' + (visible.values.length+1) + '::uuid[]';
  const restrict = (sql: string) =>
    `SELECT * FROM (${sql}) visible WHERE visible.project_id=ANY(${projectIds})`;
  return projects ? {
    sql: visible.sqlInProjects?.(projectIds) ?? restrict(visible.sql),
    byIssueIds: visible.byIssueIds && ((ids: string, projectId?: string, pointLookups?: boolean) =>
      restrict(visible.byIssueIds!(ids, projectId, pointLookups))),
    forProject: visible.forProject && ((...args) => restrict(visible.forProject!(...args))),
    forProjects: visible.forProjects && ((ids: string) => restrict(visible.forProjects!(ids))),
    projectCandidates: visible.projectCandidates && ((projectId: string, ids: string) => restrict(visible.projectCandidates!(projectId, ids))),
    rowsMatching: visible.rowsMatching && ((predicate: string) => restrict(visible.rowsMatching!(predicate))),
    forMatchingRows: visible.forMatchingRows && ((...args) => restrict(visible.forMatchingRows!(...args))),
    projectSql: visible.projectSqlInProjects?.(projectIds) ?? (visible.projectSql && `SELECT id FROM (${visible.projectSql}) visible_projects
      WHERE id=ANY(${projectIds})`),
    values: [...visible.values, projects],
  } : visible;
}

// The compact visibility rows of issues, or the issue heap until their background backfill completed.
export function compactIssueRows() {
  return backfillReady(compactIssueRowsBackfill) ? 'query_document_issue_rows' : 'issues';
}

// Reuse the visibility checks on a batch of IDs already read from an index.
export function visibleIssueSet(access:AccessService, actor:Actor, ids:string, compact = false, projectId?:string, pointLookups = false) {
  const scope = compact && visibility === defaultIssueVisibility && backfillReady(compactIssueRowsBackfill)
    ? constrainIssueReadScope(actor,access.defaultVisibleIssues(actor,false,undefined,'query_document_issue_rows'))
    : visibleIssues(access,actor);
  const project = projectId ? `$${scope.values.length+1}::uuid` : undefined;
  const sql = scope.byIssueIds?.(ids,project,pointLookups) ?? `SELECT * FROM (${scope.sql}) v WHERE v.id=ANY(${ids})${
    project ? ' AND v.project_id='+project : ''}`;
  return {sql,values:projectId ? [...scope.values,projectId] : scope.values};
}
