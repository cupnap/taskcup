import {taskcupUnion,taskcupNumber,analyticsExportText, tqlTextMatch, type AppLocale} from '@taskcup/shared';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {idSchema,type Actor,type DashboardWidget} from '@taskcup/shared';
import {AccessService,visibleIssues} from '../../core';
import {guestDirectoryFilter} from '../../core/guest-access';
import {registeredPerson} from '../../core/selectable-people';
import {aiContextChanged,type AiConnection} from '../ai';

const dimensions={
  status:{column:'status_id',table:'issue_statuses'},
  priority:{column:'priority_id',table:'issue_priorities'},
  type:{column:'type_id',table:'issue_types'},
  assignee:{column:'assignee_id',table:'users'},
} as const;
const timeColumns={created:'created_at',updated:'updated_at',resolved:'resolved_at'} as const;
const groupBy=z.enum(['status','priority','type','assignee']);
type Group=z.infer<typeof groupBy>;
type Point={label:string;count:number};
type Charts=Record<Group,Point[]>;
const text=(max:number)=>z.string().trim().min(1).max(max).regex(/^[^\0\p{Cs}]+$/u);
const day=z.string().date().refine(value=>value>='0001-01-01' && value<='9999-12-30');
const timeField=z.enum(['created','updated','resolved']);
const nameFilter=z.object({
  kind:z.literal('values'),field:z.enum(['status','priority','type','label']),
  values:z.array(text(255)).min(1).max(20),
}).strict();
const textFilter=z.object({kind:z.literal('text'),text:text(200)}).strict();
const dateFilter=z.object({kind:z.literal('dates'),field:timeField,from:day,to:day}).strict()
  .refine(({from,to})=>from<=to);
const relativeFilter=z.object({kind:z.literal('lastDays'),field:timeField,days:taskcupNumber().int().min(1).max(365)}).strict();
const modelFilter=taskcupUnion([nameFilter,textFilter,dateFilter,relativeFilter]);
type Filter=z.infer<typeof nameFilter>|z.infer<typeof textFilter>|
  {kind:'time';field:z.infer<typeof timeField>;from:string;to:string};
const widgetField=z.enum([...groupBy.options,'labels']);
const widgetPlan=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('distribution'),field:widgetField,chart:z.enum(['bar','pie'])}).strict(),
  z.object({kind:z.literal('matrix'),first:widgetField,second:widgetField}).strict(),
  z.object({kind:z.literal('createdResolved'),days:taskcupNumber().int().min(1).max(365),interval:z.enum(['day','week'])}).strict(),
]);
export const insightsOutput=z.object({
  text:text(12000),groupBy:groupBy.nullable(),title:text(255).regex(/^[^\r\n]+$/),
  filters:z.array(modelFilter).max(5).default([]),
  widget:widgetPlan.optional(),
}).strict();
export const insightsSnapshot=z.object({
  scope:z.string(),
  visibility:z.string(),
  people:z.array(idSchema).optional(),
});

type InsightVisibility=Pick<z.infer<typeof insightsSnapshot>,'scope'|'visibility'>;

export function insightScopeQuery(access:AccessService,actor:Actor,projectId:string,visibility?:string) {
  const grants=access.issueVisibilityGroups(actor,projectId);
  if (!grants) throw aiContextChanged();
  // The fragment owns its bindings. Only append bindings for this query's own inputs.
  const values:unknown[]=[...grants.values];
  const bind=(value:unknown)=>'$'+values.push(value);
  const guest=bind(Boolean(actor.guest));
  const snapshot=bind(visibility??null);
  return {
    sql:`WITH settings AS (SELECT ${guest}::boolean AS guest,${snapshot}::pg_snapshot AS snapshot)
      SELECT jsonb_build_array(g.project_wide,NOT g.project_wide AND g.author,NOT g.project_wide AND g.assignee,
        ARRAY(SELECT level FROM unnest(g.security_levels) level ORDER BY level),s.guest)::text AS scope,
        coalesce(s.snapshot,pg_current_snapshot())::text AS visibility,
        CASE WHEN s.snapshot IS NULL THEN false ELSE EXISTS (
          SELECT FROM (VALUES ('scope',true),('participants',NOT g.project_wide AND (g.author OR g.assignee))) k(kind,applies)
          WHERE k.applies AND (
            (SELECT c.revision FROM ai_insight_visibility_changes c WHERE c.project_id=g.id AND c.kind=k.kind
              AND c.revision>=pg_snapshot_xmax(s.snapshot) ORDER BY c.revision DESC LIMIT 1) IS NOT NULL
            OR EXISTS (SELECT FROM ai_insight_visibility_changes c WHERE c.project_id=g.id AND c.kind=k.kind
              AND c.revision=ANY(ARRAY(SELECT pg_snapshot_xip(s.snapshot))))
          )
        ) END AS changed FROM (${grants.sql}) g CROSS JOIN settings s`,
    values,
  };
}

export async function insightScope(access:AccessService,actor:Actor,projectId:string,client:AiConnection,
  expected?:InsightVisibility):Promise<InsightVisibility> {
  // Look up changes from transactions that started after the snapshot or were still open in it.
  const {sql,values}=insightScopeQuery(access,actor,projectId,expected?.visibility);
  const {rows:[row]}=await client.query<InsightVisibility & {changed:boolean}>(sql,values);
  if (!row || row.changed || (expected && row.scope!==expected.scope)) throw aiContextChanged();
  return {scope:row.scope,visibility:row.visibility};
}

export async function verifyInsightPeople(actor:Actor,people:string[],client:AiConnection) {
  if (!people.length) return;
  const {rowCount}=await client.query(`SELECT u.id FROM users u WHERE u.id=ANY($1::uuid[]) AND ${registeredPerson('u')}
    ${actor.guest?'AND '+guestDirectoryFilter('$2','u.id'):''}`,actor.guest?[people,actor.id]:[people]);
  if (rowCount!==people.length) throw aiContextChanged();
}

function calendarRange(filter:z.infer<typeof dateFilter>) {
  const from=new Date(filter.from+'T00:00:00Z');
  const to=new Date(filter.to+'T00:00:00Z');
  // The requested calendar day is inclusive.
  to.setUTCDate(to.getUTCDate()+1);
  return {kind:'time' as const,field:filter.field,from:from.toISOString(),to:to.toISOString()};
}

export function insightFilters(filters:z.infer<typeof insightsOutput>['filters'],now:number):Filter[] {
  return filters.map(filter=>{
    if (filter.kind==='dates') return calendarRange(filter);
    if (filter.kind==='lastDays') return {kind:'time',field:filter.field,
      from:new Date(now-filter.days*86_400_000).toISOString(),to:new Date(now).toISOString()};
    return filter;
  });
}

export function dashboardChart(projectId:string,plan:z.infer<typeof insightsOutput>):(DashboardWidget & {source:{kind:'tql';q:string}})|null {
  const {widget,groupBy}=plan;
  const shape=widget ?? (groupBy && {kind:'distribution',field:groupBy,chart:'bar'} as const);
  if (!shape) return null;
  const conditions=plan.filters.map(filter=>{
    if (filter.kind==='text') return tqlTextMatch('summary',filter.text);
    if (filter.kind==='lastDays') return `${filter.field} >= -${filter.days}d AND ${filter.field} < now()`;
    if (filter.kind==='dates') {
      const range=calendarRange(filter);
      return `${range.field} >= ${JSON.stringify(range.from)} AND ${range.field} < ${JSON.stringify(range.to)}`;
    }
    const field=filter.field==='label'?'labels':filter.field;
    return field + ' IN (' + filter.values.map(value=>JSON.stringify(value)).join(', ') + ')';
  });
  return {...shape,id:randomUUID(),column:0,source:{
    kind:'tql',q:['project = '+JSON.stringify(projectId),...conditions].join(' AND '),
  }};
}

function predicate(filter:Filter,bind:(value:unknown)=>string) {
  if (filter.kind==='text') {
    const parameter=bind(filter.text);
    const words=`plainto_tsquery('pg_catalog.russian',${parameter})`;
    return `(i.query_title_document @@ query_title_prefix(${parameter})
      OR i.query_document @@ ${words} AND to_tsvector('pg_catalog.russian',i.title) @@ ${words})`;
  }
  if (filter.kind==='time') {
    const column='i.'+timeColumns[filter.field];
    return `${column}>=${bind(filter.from)}::timestamptz AND ${column}<${bind(filter.to)}::timestamptz`;
  }
  const values=bind(filter.values)+'::text[]';
  if (filter.field==='label') return `i.labels && ${values}`;
  const {table,column}=dimensions[filter.field];
  return `i.${column} IN (SELECT id FROM ${table} WHERE lower(name) IN (SELECT lower(unnest(${values}))))`;
}

export function chartPoints(charts:Charts,group:Group,language:AppLocale) {
  const points=charts[group];
  if (points.length<=50) return points;
  const count=points.slice(49).reduce((sum,row)=>sum+row.count,0);
  return [...points.slice(0,49),{label:analyticsExportText(language, 'other')!,count}];
}

export async function projectCharts(access:AccessService,actor:Actor,projectId:string,language:AppLocale,
  client:AiConnection,groups:readonly Group[],filters:readonly Filter[]=[]) {
  const scope=visibleIssues(access,actor);
  const values:unknown[]=[...scope.values];
  const bind=(value:unknown)=>'$'+values.push(value);
  const where=[`i.project_id=${bind(projectId)}`,...filters.map(filter=>predicate(filter,bind))];
  const columns=groups.map(group=>dimensions[group].column);
  const sets=columns.map(column=>'('+column+')').join(',');
  const kind=groups.map(group=>`WHEN GROUPING(${dimensions[group].column})=0 THEN '${group}'`).join(' ');
  const names=groups.map(group=>group==='assignee'
    ?`WHEN 'assignee' THEN CASE WHEN s.assignee_id IS NULL THEN ${bind(analyticsExportText(language, 'unassigned')!)}
       ELSE coalesce(assignee.name,${bind(analyticsExportText(language, 'hiddenAssignee')!)}) END`
    :`WHEN '${group}' THEN ${group}.name`).join(' ');
  const joins=groups.map(group=>{
    const {column,table}=dimensions[group];
    const directory=group==='assignee'
      ?` AND ${registeredPerson('assignee')}${actor.guest?' AND '+guestDirectoryFilter(bind(actor.id),'assignee.id'):''}`:'';
    return `LEFT JOIN ${table} ${group} ON ${group}.id=s.${column}${directory}`;
  }).join(' ');
  const {rows:[row]}=await client.query<{points:({group:Group}&Point)[];people:string[]}>(`
    WITH stats AS (
      SELECT ${columns.join(',')},CASE ${kind} END AS dimension,count(*)::int AS count
      FROM (${scope.sql}) i WHERE ${where.join(' AND ')} GROUP BY GROUPING SETS (${sets})
    ), names AS (
      SELECT s.dimension AS "group",CASE s.dimension ${names} END AS label,s.count
        ${groups.includes('assignee')?',assignee.id AS person':''}
      FROM stats s ${joins}
    ), series AS (
      SELECT "group",label,sum(count)::int AS count FROM names GROUP BY "group",label
    )
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(series) ORDER BY "group",count DESC,label COLLATE "C") FROM series),'[]') AS points,
      ${groups.includes('assignee')?`ARRAY(
        SELECT DISTINCT person FROM names WHERE person IS NOT NULL AND "group"='assignee' AND label IN (
          SELECT label FROM series WHERE "group"='assignee' ORDER BY count DESC,label COLLATE "C" LIMIT 50
        ))`:'ARRAY[]::uuid[]'} AS people
    `,values);
  const charts:Charts={status:[],priority:[],type:[],assignee:[]};
  for (const {group,label,count} of row!.points) charts[group].push({label,count});
  return {charts,people:row!.people};
}
