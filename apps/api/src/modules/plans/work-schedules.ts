import {tokenAllows, type Actor, type Plan, type PlanWorkItem} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {visibleIssues} from '../../core';
import {aggregateHierarchy, type Rollup} from '../timeline';
import {draftIssueScope} from './draft-preview';
import type {CapacityItem} from './scheduling';
import type {Plans} from './service';
import type {PlanWorkScope} from './work-scope';
import {
  effectiveParent, overridden, ownEnd, ownStart, rebind, scenarioDrafts, scheduleJoins, schedules,
  sprintOutside, summaryFields, targetEnd, targetStart, type Bind, type Fragment,
} from './work-sql';
import type {WorkScope} from './work-visibility';

export type SummaryIssue = {
  id:string;parentId:string|null;hierarchyLevel:number;status:PlanWorkItem['statusCategory'];
  start:string|null;end:string|null;
  links:string[]|null;
};
export const rolledSpan = (item:Pick<SummaryIssue,'start'|'end'>, rollup?:Rollup) => ({
  start:item.start ?? rollup?.rolledUpStart ?? null,end:item.end ?? rollup?.rolledUpEnd ?? null,
});
export const datesOutside = (start:string|null,end:string|null,from:string|null,to:string|null) =>
  !!start && !!from && start < from || !!end && !!to && end > to;
type ItemSchedule = Pick<SummaryIssue,'id'|'parentId'|'hierarchyLevel'|'status'|'start'|'end'> & {
  points:number|null;seconds:number|null;sprintOutside:boolean;day:string;key:string|null;
};
type CapacitySchedule = ItemSchedule & Pick<CapacityItem,'teamId'|'sprintId'|'sprintBoardId'>;
const addEstimate = (left:number|null,right:number|null) =>
  left === null ? right : right === null ? left : Math.min(Number.MAX_VALUE,left+right);

// Issue dates, estimates and hierarchy that plan pages, dependencies and capacity share.
export class PlanWorkSchedules {
  constructor(private readonly plans: Plans, private readonly scope: PlanWorkScope) {}

  capacityFields(rows:CapacitySchedule[],rollups?:Map<string,Rollup>):CapacityItem[] {
    return rows.map(row => ({
      id:row.id,level:row.hierarchyLevel,teamId:row.teamId,sprintId:row.sprintId,sprintBoardId:row.sprintBoardId,
      statusCategory:row.status,estimate:row.points,originalEstimate:row.seconds,...rolledSpan(row,rollups?.get(row.id)),
    }));
  }

  async dependencyDates(
    client:PoolClient,plan:Plan,actor:Actor,scenario:string,ids:readonly string[],projects?:ReadonlySet<string>,
  ) {
    if (!ids.length) return new Map<string,{key:string;start:string|null;end:string|null}>();
    const rows = await this.scheduleRows(client,plan,actor,scenario,ids,projects);
    const rollups = aggregateHierarchy(rows,rolledSpan);
    const dates = new Map<string,{key:string;start:string|null;end:string|null}>();
    for (const row of rows)
      if (row.key) dates.set(row.id,{key:row.key,...rolledSpan(row,rollups.get(row.id))});
    return dates;
  }

  async scheduleRows(
    client:PoolClient,plan:Plan,actor:Actor,scenario:string,ids:readonly string[],projects?:ReadonlySet<string>, forCapacity = false,
  ) {
    const scope = await this.detailScope(client,actor,plan,scenario,ids,projects);
    return this.readScheduleRows(client,actor,scenario,scope,ids,forCapacity);
  }

  async readScheduleRows(
    client:PoolClient,actor:Actor,scenario:string,scope:Fragment,ids:readonly string[]|undefined,forCapacity:boolean,
  ) {
    const values = [...scope.values];
    const bind:Bind = value => '$' + values.push(value);
    const drafts = scenarioDrafts(bind(scenario));
    const scheduling = schedules(this.plans.access,actor,bind,'related',false);
    const canReadTeams = forCapacity && await this.plans.access.can(actor,'teams.view',{},client,'read');
    // Capacity hydrates thousands of candidates in one batch. Keep their joins
    // set-based even if statistics still describe the pre-import relations.
    if (forCapacity) await client.query('SET LOCAL enable_nestloop=off');
    const {rows} = await client.query<CapacitySchedule>(
      `WITH related AS MATERIALIZED (SELECT ${summaryFields},i.number,i.story_points,i.worklog_original,i.team_id FROM (${scope.sql}) i),
        ${drafts},${scheduling}
        SELECT i.id,${effectiveParent} AS "parentId",t.hierarchy_level AS "hierarchyLevel",s.category AS status,
          ${ownStart}::text AS start,${ownEnd}::text AS "end",
          ${overridden("->'storyPoints'",'float8','i.story_points')} AS points,
          ${overridden("->'originalEstimate'",'int','i.worklog_original')} AS seconds,
          coalesce(${sprintOutside},false) AS "sprintOutside",current_date::text AS day,
          ${forCapacity ? 'sprint.id AS "sprintId",sprint.board_id AS "sprintBoardId",team.id AS "teamId",' : ''}
          ${ids ? `CASE WHEN i.id=ANY(${bind(ids)}::uuid[]) THEN p.key||'-'||i.number END` : 'NULL::text'} AS key
        FROM related i ${scheduleJoins}
        JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id JOIN projects p ON p.id=i.project_id
        ${forCapacity ? `LEFT JOIN teams team ON ${canReadTeams} AND team.id=${overridden("->'team'",'uuid','i.team_id')}
          AND team.archived_at IS NULL` : ''}
        ${ids ? '' : 'ORDER BY i.project_id,i.number'}`,
      values,
    );
    return rows;
  }

  private indexedChildren(projectIds:string,fields:string) {
    // Match the partial (project_id, parent_id, id) index. A single scan
    // over a project ID array can pick a full project index after imports.
    return `SELECT child.* FROM unnest(${projectIds}::uuid[]) p(id)
      CROSS JOIN LATERAL (
        SELECT ${fields} FROM issues WHERE project_id=p.id AND parent_id IS NOT NULL AND deleted_at IS NULL
        ORDER BY parent_id,id OFFSET 0
      ) child`;
  }

  private hierarchyRows(items:string,fields:string,projects:ReadonlySet<string>|undefined,bind:Bind) {
    if (!projects) return `SELECT ${fields} FROM ${items} i WHERE i.parent_id IS NOT NULL`;
    return `SELECT visible.* FROM (${this.indexedChildren(bind([...projects]),'id')}) child
      CROSS JOIN LATERAL (SELECT ${fields} FROM ${items} i WHERE i.id=child.id OFFSET 0) visible`;
  }

  async hasHierarchy(client:PoolClient,scenario:string,scope:WorkScope) {
    const values = [...scope.values];
    const bind:Bind = value => '$' + values.push(value);
    const children = this.hierarchyRows('(' + scope.sql + ')','i.id',scope.directProjects,bind);
    const {rows:[state]} = await client.query<{present:boolean}>(`SELECT EXISTS (SELECT FROM (${children}) edge)
      OR EXISTS (SELECT FROM plan_drafts WHERE scenario_id=${bind(scenario)} AND patch?'parentId') AS present`,values);
    return state!.present;
  }

  private async detailScope(client: PoolClient, actor: Actor, plan: Plan, scenario:string, ids: readonly string[],
    projects?:ReadonlySet<string>) {
    const base = visibleIssues(this.plans.access,actor);
    const visible = projects ? draftIssueScope(base,scenario,this.plans.access,actor,projects) : base;
    const pageIds = '$' + (visible.values.length+1);
    const scenarioParam = '$' + (visible.values.length+2);
    const {rows} = await client.query<{id:string}>(
      `WITH RECURSIVE visible AS NOT MATERIALIZED (${visible.sql}),
        moved AS MATERIALIZED (
          SELECT issue_id,(patch->>'parentId')::uuid AS parent_id FROM plan_drafts
          WHERE scenario_id=${scenarioParam} AND patch?'parentId'
        ),
        parents AS MATERIALIZED (
          SELECT i.id,CASE WHEN m.issue_id IS NULL THEN i.parent_id ELSE m.parent_id END AS parent_id
          FROM unnest(${pageIds}::uuid[]) page(id)
          CROSS JOIN LATERAL (SELECT id,parent_id FROM visible WHERE id=page.id OFFSET 0) i
          LEFT JOIN moved m ON m.issue_id=i.id
        ),
        neighborhood(id,parent_id) AS (
          SELECT id,parent_id FROM parents
          UNION
          SELECT child.id,child.parent_id FROM neighborhood n CROSS JOIN LATERAL (
            SELECT id,parent_id FROM visible WHERE parent_id=n.id AND id NOT IN (SELECT issue_id FROM moved)
            UNION ALL
            SELECT v.id,m.parent_id FROM moved m
            CROSS JOIN LATERAL (SELECT id FROM visible WHERE id=m.issue_id OFFSET 0) v WHERE m.parent_id=n.id
            OFFSET 0
          ) child
        )
        SELECT id FROM neighborhood
        UNION
        SELECT parent.id FROM (SELECT DISTINCT parent_id FROM parents WHERE parent_id IS NOT NULL) p
        CROSS JOIN LATERAL (SELECT id FROM visible WHERE id=p.parent_id OFFSET 0) parent`,
      [...visible.values,ids,scenario],
    );
    // Apply source predicates only to this neighborhood. Filtering on sources
    // during the recursive index probe can make stale estimates choose a broad scan.
    const selected = rows.map(({id}) => id);
    const scope = await this.scope.workItemScope(client,actor,plan,selected);
    return projects ? draftIssueScope(scope,scenario,this.plans.access,actor,projects,selected) : scope;
  }

  async details(
    client: PoolClient, plan: Plan, actor: Actor, scenario: string, ids: readonly string[], projects?:ReadonlySet<string>,
  ) {
    if (!ids.length) return new Map<string,PlanWorkItem>();
    const tree = await this.scheduleRows(client,plan,actor,scenario,ids,projects);
    const nodes = new Map(tree.map(row => [row.id,row]));
    const details = [...new Set([...ids,...ids.flatMap(id => {
      const parent = nodes.get(id)?.parentId;
      return parent && nodes.has(parent) ? [parent] : [];
    })])];
    const scoped = await this.scope.workItemScope(client,actor,plan,details);
    const scope = projects ? draftIssueScope(scoped,scenario,this.plans.access,actor,projects,details) : scoped;
    const values = [...scope.values];
    const bind: Bind = value => '$' + values.push(value);
    const pageIds = bind(ids);
    const drafts = scenarioDrafts(bind(scenario));
    const scheduling = schedules(this.plans.access,actor,bind,'related',true);
    const canReadTeams = await this.plans.access.can(actor,'teams.view',{},client,'read');
    const edits = rebind(this.plans.access.issueReadGrantScope(actor,'issue.edit'),bind);
    const user = bind(actor.id);
    const editable = plan.canEdit && tokenAllows(actor,'plans.change',true) && tokenAllows(actor,'issue.edit',true);
    const {rows:items} = await client.query<PlanWorkItem>(
      `WITH related AS MATERIALIZED (
          SELECT ${summaryFields},i.number,i.title,i.priority_id,i.assignee_id,i.team_id,i.author_id,
            i.story_points,i.worklog_original,i.updated_at
          FROM (${scope.sql}) i
        ),
        ${drafts},${scheduling},
        own_schedule AS MATERIALIZED (
          SELECT i.id,${effectiveParent} AS parent_id,${ownStart} AS start,${ownEnd} AS finish,
            ${overridden("->'storyPoints'",'float8','i.story_points')} AS points,
            ${overridden("->'originalEstimate'",'int','i.worklog_original')} AS seconds,
            ${targetStart} AS target_start,${targetEnd} AS target_end,
            sprint.id AS sprint_id,sprint.name AS sprint_name,sprint.board_id,sprint.start_date AS sprint_start,
            sprint.end_date AS sprint_end,sprint.status AS sprint_status,rv.names AS releases,
            ${sprintOutside} AS sprint_outside,
            coalesce((d.patch ${canReadTeams ? '' : "- 'team'"} )<>'{}'::jsonb,false) AS drafted,
            ${overridden("->'assigneeId'",'uuid','i.assignee_id')} AS assignee_id,
            ${overridden("->'team'",'uuid','i.team_id')} AS team_id
          FROM related i ${scheduleJoins}
        ),
        write_grants AS MATERIALIZED (
          SELECT * FROM (${edits}) allowed WHERE id IN (SELECT project_id FROM related WHERE id=ANY(${pageIds}::uuid[]))
        )
        SELECT i.id,i.project_id AS "projectId",
          CASE WHEN i.number<0 THEN p.key||' · '||abs(i.number) ELSE p.key||'-'||i.number END AS key,i.title,p.name AS project,
          parent.id AS "parentId",
          parent_project.key||CASE WHEN parent_item.number<0 THEN ' · '||abs(parent_item.number) ELSE '-'||parent_item.number END AS "parentKey",
          parent_item.title AS "parentTitle",
          t.hierarchy_level AS level,t.name AS type,t.id AS "typeId",
          s.name AS status,s.id AS "statusId",s.category AS "statusCategory",priority.name AS priority,
          u.id AS "assigneeId",u.name AS assignee,team.id AS "teamId",team.name AS team,
          own.sprint_id AS "sprintId",own.sprint_name AS sprint,own.board_id AS "sprintBoardId",
          own.sprint_start::text AS "sprintStart",own.sprint_end::text AS "sprintEnd",own.sprint_status AS "sprintStatus",
          coalesce(own.releases,'[]'::jsonb) AS releases,
          jsonb_build_object('start',own.target_start::text,'end',own.target_end::text) AS "targetDates",
          own.start::text AS "ownStart",own.finish::text AS "ownEnd",
          own.points AS estimate,own.seconds AS "originalEstimate",
          (${editable} AND (i.number<0 OR coalesce(g.general OR g.author AND i.author_id=${user} OR g.assignee AND i.assignee_id=${user},false))) AS "canEdit",
          (i.updated_at AT TIME ZONE 'UTC')::text AS revision,
          CASE WHEN i.number<0 THEN 'create' WHEN own.drafted THEN 'update' END AS "draftKind"
        FROM related i JOIN own_schedule own USING(id)
        LEFT JOIN own_schedule parent ON parent.id=own.parent_id
        LEFT JOIN related parent_item ON parent_item.id=parent.id LEFT JOIN projects parent_project ON parent_project.id=parent_item.project_id
        JOIN projects p ON p.id=i.project_id JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id
        JOIN issue_priorities priority ON priority.id=i.priority_id
        LEFT JOIN users u ON u.id=own.assignee_id LEFT JOIN teams team ON ${canReadTeams} AND team.id=own.team_id AND team.archived_at IS NULL
        LEFT JOIN write_grants g ON g.id=i.project_id WHERE i.id=ANY(${pageIds}::uuid[])`,values,
    );
    const estimates = new Map<string,Pick<ItemSchedule,'points'|'seconds'>>();
    const rollups = aggregateHierarchy(tree,(row,children) => {
      const leaves = estimates.get(row.id) ?? row;
      const points = estimates.get(row.parentId!)?.points ?? null;
      const seconds = estimates.get(row.parentId!)?.seconds ?? null;
      estimates.set(row.parentId!,{points:addEstimate(points,leaves.points),seconds:addEstimate(seconds,leaves.seconds)});
      return rolledSpan(row,children);
    });
    return new Map(items.map(item => {
      const row = nodes.get(item.id)!;
      const parent = item.parentId ? nodes.get(item.parentId) : undefined;
      const {start,end} = rolledSpan(row,rollups.get(row.id));
      const sums = estimates.get(row.id);
      const warnings:PlanWorkItem['warnings'] = [];
      if (row.status !== 'done' && end && end < row.day) warnings.push('overdue');
      if (start && end && start > end) warnings.push('invalidDates');
      if (parent && datesOutside(start,end,parent.start,parent.end)) warnings.push('parentDates');
      if (row.sprintOutside) warnings.push('sprintDates');
      return [item.id,{...item,start,end,warnings,
        rolledUpEstimate:sums?.points ?? item.estimate,rolledUpOriginalEstimate:sums?.seconds ?? item.originalEstimate}];
    }));
  }
}
