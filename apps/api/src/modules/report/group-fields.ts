import {additionalReportGroupFields, type Action, type Actor, type DashboardField, type ReportGroupField} from '@taskcup/shared';
import type {AccessService} from '../../core';
import {guestDirectoryFilter} from '../../core/guest-access';
import {registeredPerson} from '../../core/selectable-people';

type GroupField = typeof additionalReportGroupFields[number];
type CollectionField = 'fixVersions' | 'affectedVersions' | 'component';
type Matches = {
  values: unknown[];
  heapOrder: boolean;
  projectId: string | null;
  selectMatches: (projection: string) => string;
};

const issueColumns = ['id','project_id','number','title','status_id','priority_id','assignee_id','type_id','author_id',
  'resolution_id','resolved_at'].map(column => 'i.' + column).join(',');

function additionalField(field: ReportGroupField): field is GroupField {
  return additionalReportGroupFields.some(option => option === field);
}

function collectionField(field: ReportGroupField): field is CollectionField {
  return field === 'fixVersions' || field === 'affectedVersions' || field === 'component';
}

function projectScope(access: AccessService, actor: Actor, action: Action, values: unknown[]) {
  const projects = access.accessibleProjects(actor,action,'read');
  const start = values.length;
  values.push(...projects.values);
  return projects.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (start + Number(index)));
}

function collectionMembers(field: CollectionField, access: AccessService, actor: Actor, values: unknown[],
  projectId: string | null, name?: string,
) {
  const permitted = projectScope(access, actor, field === 'component' ? 'components.view' : 'project.view', values);
  const local = projectId ? `WHERE id=$${values.push(projectId)}` : '';
  const relations = field === 'component'
    ? 'issue_components link JOIN project_components item ON item.id=link.component_id'
    : `release_issue_versions link JOIN release_versions item ON item.id=link.version_id AND link.field=$${values.push(field)}`;
  const named = name === undefined ? '' : `WHERE item.name=$${values.push(name)}`;
  return `WITH readable_group_projects AS MATERIALIZED (
      SELECT id FROM (${permitted}) visible ${local}
    )
    SELECT link.issue_id,item.name FROM ${relations}
    JOIN readable_group_projects allowed ON allowed.id=link.project_id ${named}`;
}

export function collectionGroupIssueRows(plan: Matches, field: ReportGroupField, value: string | undefined,
  access: AccessService, actor: Actor,
) {
  if (!collectionField(field)) return undefined;
  const values = [...plan.values];
  const members = collectionMembers(field,access,actor,values,plan.projectId,value);
  // Both membership relations have a non-null issue_id. A blank group
  // includes issues without any readable membership in this dimension.
  const source = plan.selectMatches('i.id,i.number,i.title,i.project_id');
  return {values,sql:`SELECT i.id,i.number,i.title,p.key || '-' || i.number AS key
    FROM (${source}) i JOIN projects p ON p.id=i.project_id
    WHERE (i.id ${value === undefined ? 'NOT IN' : 'IN'} (SELECT issue_id FROM (${members}) grouped)) IS TRUE`};
}

// The shared statistics code already handles multi-valued groups and empty
// fields. Give it the report's grouping values through that same array column.
export function reportGroupPlan(plan: Matches, field: ReportGroupField, access: AccessService, actor: Actor):
  Matches & {field: DashboardField; collectionJoin?: boolean} {
  if (!additionalField(field)) return {...plan,field};
  const values = [...plan.values];
  if (collectionField(field)) {
    const source = plan.selectMatches('i.id,i.resolved_at');
    const members = collectionMembers(field,access,actor,values,plan.projectId);
    return {
      ...plan,values,field:'labels',collectionJoin:true,
      selectMatches: projection => `WITH report_group_memberships AS MATERIALIZED (${members})
      SELECT ${projection} FROM (
        SELECT issue.id,issue.resolved_at,ARRAY[grouped.name::text] AS labels
        FROM (${source}) issue LEFT JOIN report_group_memberships grouped ON grouped.issue_id=issue.id
      ) i`,
    };
  }

  const source = plan.selectMatches(issueColumns);
  const lookup = field === 'resolution' ? 'issue_resolutions item ON item.id=issue.resolution_id'
    : field === 'project' ? `projects item ON item.id=issue.project_id AND item.id IN (
      SELECT id FROM (${projectScope(access,actor,'project.view',values)}) allowed)`
    : `users item ON item.id=issue.author_id AND ${registeredPerson('item')}
      ${actor.guest ? 'AND ' + guestDirectoryFilter('$' + values.push(actor.id),'item.id') : ''}`;
  return {
    ...plan,values,field:'labels',heapOrder:false,
    selectMatches: projection => `SELECT ${projection} FROM (
      SELECT issue.*,array_remove(ARRAY[item.name::text],NULL) AS labels
      FROM (${source}) issue LEFT JOIN ${lookup}
    ) i`,
  };
}
