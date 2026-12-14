import {planCustomGroupingSchema, type Actor, type Plan, type PlanCustomGrouping, type PlanGrouping, type PlanWorkItem,
  type QueryCell, type QueryColumn} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {QueryService} from '../query';

const groupingKinds = ['select','multiselect','user','users','labels','radio','checkboxes','cascade'];
type GroupingField = {id:PlanCustomGrouping;name:string};
type GroupingProjection = 'component' | 'labels' | PlanCustomGrouping;

export const customGrouping = (value:PlanGrouping): value is PlanCustomGrouping => planCustomGroupingSchema.safeParse(value).success;

export async function availableGroupingFields(
  client:PoolClient, plan:Plan, projects:ReadonlySet<string>, ids?:readonly PlanCustomGrouping[],
) {
  if (!projects.size) return [];
  const values:unknown[] = [[...projects],groupingKinds,plan.exclusions.typeIds];
  const selected = ids
    ? 'AND d.id=ANY($' + values.push(ids.map(id => id.slice(3,-1))) + '::uuid[])' : '';
  const {rows} = await client.query<GroupingField>(
    `WITH available_types AS MATERIALIZED (
       SELECT t.id,t.project_id FROM issue_types t WHERE t.project_id=ANY($1::uuid[]) AND t.available
         AND t.id<>ALL($3::uuid[]) AND t.catalogue_id<>ALL($3::uuid[])
     )
     SELECT 'cf['||d.id||']' AS id,d.name FROM customfield_definitions d
     WHERE d.kind=ANY($2::text[]) ${selected} AND EXISTS (
       SELECT FROM available_types t WHERE
         (d.owner_project_id IS NULL OR d.owner_project_id=t.project_id) AND customfield_visible(d,t.project_id,t.id)
     ) ORDER BY lower(d.name),d.id`,values,
  );
  return rows;
}

function asGroupValues(value:QueryCell | Date | undefined):string[] {
  if (typeof value === 'string' && value) return [value];
  return Array.isArray(value) ? [...new Set(value)] : [];
}

const needsProjection = (group:PlanGrouping): group is GroupingProjection =>
  group === 'component' || group === 'labels' || customGrouping(group);

function standardValues(item:PlanWorkItem, group:Exclude<PlanGrouping,GroupingProjection>, levels:ReadonlyMap<number,string>) {
  if (group === 'none') return [];
  if (group === 'hierarchy') return asGroupValues(levels.get(item.level) ?? item.type);
  if (group === 'release') return asGroupValues(item.releases.map(({name}) => name));
  return asGroupValues(item[group]);
}

export async function groupPlanItems(
  client:PoolClient, queries:QueryService, actor:Actor, items:PlanWorkItem[], requested:readonly (PlanGrouping | undefined)[],
) {
  const groups = [...new Set(requested.filter((group):group is PlanGrouping => !!group && group !== 'none'))];
  if (!items.length || !groups.length) return;
  const customIds = groups.filter(customGrouping);
  const {rows: supported} = customIds.length ? await client.query<{id:string}>(
    'SELECT id FROM customfield_definitions WHERE id=ANY($1::uuid[]) AND kind=ANY($2::text[])',
    [customIds.map(id => id.slice(3,-1)),groupingKinds],
  ) : {rows:[]};
  const supportedIds = new Set(supported.map(({id}) => 'cf[' + id + ']'));
  const columns:QueryColumn[] = groups.filter(needsProjection).filter(group => !customGrouping(group) || supportedIds.has(group));
  const projection = columns.length
    ? (await queries.projectIssueFields(client,actor,items.map(({id}) => id),columns)).rows : [];
  const byIssue = new Map(projection.map(row => [row.id,row]));
  const hierarchy = groups.includes('hierarchy')
    ? (await client.query<{level:number;name:string}>('SELECT level,name FROM issue_hierarchy_levels')).rows : [];
  const levels = new Map(hierarchy.map(({level,name}) => [level,name]));
  for (const item of items) {
    const values = byIssue.get(item.id);
    item.groupValues = Object.fromEntries(groups.map(group => [group, needsProjection(group)
      ? asGroupValues(values?.[group]) : standardValues(item,group,levels)]));
  }
}
