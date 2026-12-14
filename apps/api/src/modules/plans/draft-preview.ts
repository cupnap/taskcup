import type {Actor} from '@taskcup/shared';
import type {AccessService} from '../../core';
import type {WorkScope} from './work-visibility';

export function visibleDraftCreations(
  access:AccessService, actor:Actor, projects:ReadonlySet<string>, bind:(value:unknown) => string,
) {
  const grant = access.issueReadGrantScope(actor,'issue.view');
  const parameters = grant.values.map(bind);
  const user = bind(actor.id);
  const sourceProjects = bind([...projects]);
  const sql = grant.sql.replace(/\$(\d+)/g,(_match,index:string) => parameters[Number(index)-1]!);
  return `SELECT c.* FROM plan_draft_creates c
    JOIN (${sql}) g ON g.id=c.project_id
    WHERE c.project_id=ANY(${sourceProjects}::uuid[])
      AND (g.general OR g.author AND c.author_id=${user}
        OR g.assignee AND (c.issue->>'assigneeId')::uuid=${user})`;
}

export function draftIssueScope(
  scope:WorkScope, scenario:string, access:AccessService, actor:Actor, projects:ReadonlySet<string>, ids?:readonly string[],
):WorkScope {
  if (!projects.size) return scope;
  const values = [...scope.values];
  const bind = (value:unknown) => '$' + values.push(value);
  // Preview rows have the same shape as saved issues, so paging, schedules
  // and hierarchy can operate on both using the same query plan.
  const preview = `SELECT virtual.* FROM (${visibleDraftCreations(access,actor,projects,bind)}) c
    CROSS JOIN LATERAL jsonb_populate_record(NULL::issues,jsonb_build_object(
      'id',c.id,'number',-c.position,'project_id',c.project_id,'author_id',c.author_id,
      'title',c.issue->'title','type_id',c.issue->'typeId','status_id',c.issue->'statusId',
      'priority_id',c.issue->'priorityId','parent_id',c.issue->'parentId',
      'board_sprint_id',c.sprint_id,'updated_at','2000-01-01T00:00:00Z',
      'assignee_id',c.issue->'assigneeId','labels',c.issue->'labels','due_date',c.issue->'dueDate',
      'target_start',c.issue#>'{extensions,targetDates,start}','target_end',c.issue#>'{extensions,targetDates,end}',
      'story_points',c.issue#>'{extensions,storyPoints}','worklog_original',c.issue#>'{extensions,originalEstimate}',
      'team_id',c.issue#>'{extensions,team}'
    )) virtual
    WHERE c.scenario_id=${bind(scenario)}
      ${ids ? 'AND c.id=ANY(' + bind(ids) + '::uuid[])' : ''}`;
  return {...scope,sql:`(${scope.sql}) UNION ALL (${preview})`,values,draftProjects:projects};
}
