import type {
  Actor, SavedReport, SavedReportData, SavedReportWidget, SavedReportWidgetData,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, type Database} from '../../core';
import {aggregates, readStatisticsFields} from '../dashboard';
import {type QueryService, readPlanCount, readPlanPage, type SavedFilters} from '../query';

type Snapshot = Parameters<QueryService['matchSnapshot']>[1];
type Prepare = Parameters<Snapshot>[1];
type Plan = Awaited<ReturnType<Prepare>>;
type Row = SavedReportWidgetData['rows'][number];
type Aggregate = Extract<Parameters<typeof aggregates>[2][number], {kind: 'distribution' | 'matrix' | 'createdResolved'}>;

const missingFilter = () => new ApiError(404,'NOT_FOUND','Saved filter not found');

function aggregate(widget: SavedReportWidget): Aggregate | undefined {
  switch (widget.kind) {
    case 'distribution': return {id:widget.id,kind:widget.kind,field:widget.field};
    case 'matrix': return {id:widget.id,kind:widget.kind,first:widget.first,second:widget.second};
    case 'timeline': return {id:widget.id,kind:'createdResolved',days:widget.days,interval:widget.interval};
  }
}

async function sources(filters: SavedFilters, client: PoolClient, actor: Actor, widgets: SavedReportWidget[]) {
  const ids = [...new Set(widgets.flatMap(({source}) => source.kind === 'filter' ? [source.id] : []))];
  return filters.readableTexts(actor,ids,client);
}

function sameSource(before: SavedReportWidget['source'] | undefined, next: SavedReportWidget['source']) {
  return next.kind === 'filter' ? before?.kind === 'filter' && before.id === next.id
    : before?.kind === 'tql' && before.q === next.q;
}

export async function validateSavedWidgets(client: PoolClient, actor: Actor, projectId: string, filters: SavedFilters,
  prepare: Prepare, bindings: Parameters<Snapshot>[2], widgets: SavedReportWidget[], previous: SavedReportWidget[] = [],
) {
  const old = new Map(previous.map(widget => [widget.id,widget]));
  // Project admins can rearrange existing widgets even when a source is private.
  // Every render still evaluates the source and issues with the viewer's permissions.
  const changedSources = widgets.filter(({id,source}) => !sameSource(old.get(id)?.source,source));
  const available = await sources(filters,client,actor,changedSources);
  const queries = new Set<string>();
  for (const {source} of changedSources) {
    if (source.kind === 'tql') queries.add(source.q);
    else {
      const filter = available.get(source.id);
      if (!filter || filter.projectId && filter.projectId !== projectId) throw missingFilter();
      queries.add(filter.q);
    }
  }
  for (const q of queries) await prepare(q);
  const fields: string[] = [];
  for (const widget of widgets) {
    const before = old.get(widget.id);
    if (widget.kind === 'distribution' && before?.kind === 'distribution' && widget.field === before.field) continue;
    if (widget.kind === 'matrix' && before?.kind === 'matrix' &&
        widget.first === before.first && widget.second === before.second) continue;
    const settings = aggregate(widget);
    if (settings) fields.push(...Object.keys(await readStatisticsFields(client,prepare,settings) ?? {}));
  }
  return {fields:[...new Set(fields)], bindings:[...queries].flatMap(bindings)};
}

async function list(db:Database, client:PoolClient, plan:Plan, pageSize:number, total?:number) {
  const {rows:page} = await readPlanPage(db,client,plan,{limit:pageSize},total===undefined);
  const ids = page.items.map(({id}) => id);
  total ??= page.items[0]?.matched ?? (page.nextCursor ? await readPlanCount(client,plan) : ids.length);
  const rows = ids.length ? (await client.query<Row>(
    `SELECT p.key||'-'||i.number AS key,i.title,s.name AS status
    FROM unnest($1::uuid[]) WITH ORDINALITY page(id,position)
    JOIN issues i ON i.id=page.id JOIN projects p ON p.id=i.project_id
    JOIN issue_statuses s ON s.id=i.status_id ORDER BY page.position`, [ids],
  )).rows : [];
  return {rows,total};
}

async function activity(client: PoolClient, plan: Plan, pageSize: number) {
  const source = plan.selectMatches('i.id,i.author_id,i.created_at,i.project_id');
  const {rows} = await client.query<Row>(`
    WITH matched AS MATERIALIZED (${source}), recent AS (
      (SELECT id AS event_id,id AS issue_id,author_id AS actor_id,created_at AS stamp,'created' AS field
       FROM matched ORDER BY stamp DESC,event_id DESC LIMIT ${pageSize})
      UNION ALL
      (SELECT h.id,h.issue_id,h.actor_id,h.created_at,h.field
       FROM issue_history h JOIN matched m ON m.id=h.issue_id
       WHERE h.field IN ('statusId','resolutionId','title','priorityId','typeId','dueDate','storyPoints','labels')
         AND (h.reference_project_id IS NULL OR h.reference_project_id=m.project_id)
       ORDER BY h.created_at DESC,h.id DESC LIMIT ${pageSize})
    ), page AS (SELECT * FROM recent ORDER BY stamp DESC,event_id DESC LIMIT ${pageSize})
    SELECT p.key || '-' || i.number AS key,i.title,
      to_char(page.stamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,page.field,CASE WHEN u.anonymous_author THEN NULL ELSE u.name END AS actor
    FROM page JOIN issues i ON i.id=page.issue_id JOIN projects p ON p.id=i.project_id
    JOIN users u ON u.id=page.actor_id ORDER BY page.stamp DESC,page.event_id DESC`, plan.values,
  );
  return rows;
}

function widgetError(id: string, error: unknown): SavedReportWidgetData {
  if (!(error instanceof ApiError) || ![400,404].includes(error.getStatus())) throw error;
  return {id,rows:[],error:error.getStatus() === 404 ? 'NOT_FOUND' : 'INVALID_INPUT'};
}

export async function readSavedWidgets(db: Database, client: PoolClient, actor: Actor, projectId: string, access: AccessService,
  filters: SavedFilters, prepare: Prepare, {id,name,revision,layout:{widgets}}: SavedReport,
): Promise<SavedReportData> {
  const available = await sources(filters,client,actor,widgets);
  const output = new Map<string,SavedReportWidgetData>();
  const groups = new Map<string,SavedReportWidget[]>();
  for (const widget of widgets) {
    const {source} = widget;
    const filter = source.kind === 'filter' ? available.get(source.id) : undefined;
    if (source.kind === 'filter' && (!filter || filter.projectId && filter.projectId !== projectId)) {
      output.set(widget.id,widgetError(widget.id,missingFilter()));
      continue;
    }
    const q = source.kind === 'tql' ? source.q : filter!.q;
    const group = groups.get(q);
    if (group) group.push(widget);
    else groups.set(q,[widget]);
  }
  for (const [q,group] of groups) {
    let plan: Plan;
    try {
      plan = await prepare(q,undefined,{resultProjectId:projectId,page:group.some(widget => widget.kind==='results')});
    } catch (error) {
      for (const widget of group) output.set(widget.id,widgetError(widget.id,error));
      continue;
    }
    const settings: Aggregate[] = [];
    const fieldNames = new Map<string,Record<string,string>>();
    let total: number | undefined;
    for (const widget of group) {
      const spec = aggregate(widget);
      if (spec) {
        try {
          const names = await readStatisticsFields(client,prepare,spec);
          if (names) fieldNames.set(widget.id,names);
          settings.push(spec);
        } catch (error) {
          output.set(widget.id,widgetError(widget.id,error));
        }
      } else if (widget.kind === 'activity') {
        output.set(widget.id,{id:widget.id,rows:await activity(client,plan,widget.pageSize)});
      } else if (widget.kind === 'results') {
        const page = await list(db,client,plan,widget.pageSize,total);
        total = page.total;
        output.set(widget.id,{id:widget.id,...page});
      } else if (widget.kind === 'count') {
        total ??= await readPlanCount(client,plan);
        output.set(widget.id,{id:widget.id,rows:[],total});
      }
    }
    if (settings.length) {
      const projectReferences = access.accessibleProjects(actor,'project.view','read');
      for (const data of await aggregates(client,plan,settings,projectReferences,actor.language,actor)) {
        const names = fieldNames.get(data.id);
        output.set(data.id,{id:data.id,rows:data.rows,truncated:data.truncated,axes:data.axes,fieldNames:names});
      }
    }
  }
  return {id,name,revision,widgets:widgets.map(({source: _source,...widget}) => ({...widget,data:output.get(widget.id)!}))};
}
