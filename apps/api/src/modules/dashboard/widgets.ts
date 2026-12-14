import {ExternalLinks} from '../links';
import {constantText, localeSql} from '../../core/issue-constant-text';
import {systemActorName} from '../../core/request-locale';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {commentAudienceCte} from '../../core/comment-audience';
import {commentAudienceSql, commentHistoryAudienceSql} from '../issues';
import type { Actor, AppLocale, QueryExportColumn, DashboardData, DashboardWidget, DashboardWidgetData } from '@taskcup/shared';
import { statisticsFieldId } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, notFound } from '../../core';
import { bindQueryScope, gadgetLockTimeout, gadgetSlots, QueryService, SavedFilters, readPlanCount, readPlanPage, selectIssueColumns } from '../query';
import { Dashboards } from './store';
import { customStatisticsReferences, readStatisticsFields } from './statistics-fields';
import { BoardConfig, BoardSprints } from '../boards';
import { issueExtensionHistoryFilter } from '../issues';
import { personalGadget } from './personal-gadgets';
import { countFavoriteFilter } from './filter-counts';
import { agileGadget } from './agile-gadgets';
import { calendarGadget } from './calendar';
import { analyticalGadget } from './analytical-gadgets';
import { aggregates, isAggregate } from './aggregates';
import { preferDashboardHeap } from './scan-policy';
import {analyticsLocale, dashboardDocument, exportProhibited, exportableProjectReferences, requireAnalyticsFields, requireAnalyticsProjects} from '../export';

type ReadWork = Parameters<QueryService['matchSnapshot']>[1];
type Prepare = Parameters<ReadWork>[1];
type Plan = Awaited<ReturnType<Prepare>>;
type WidgetRow = DashboardWidgetData['rows'][number];
const defaultPageSize = 20;
const personalConditions = {
  inProgress: 'assignee = currentUser() AND statusCategory = in_progress',
  voted: 'issue IN votedIssues()',
  watched: 'issue IN watchedIssues()',
};

async function table(db: Database, client: PoolClient, plan: Plan, fields: QueryExportColumn[], pageSize: number, locale?: AppLocale) {
  const {rows: page} = await readPlanPage(db, client, plan, {limit: pageSize}, true);
  const ids = page.items.map(({id}) => id);
  const total = page.items[0]?.matched ?? (page.nextCursor ? await readPlanCount(client,plan) : ids.length);
  if (!ids.length) return {rows: [], total};
  const source = `SELECT i.id,p.key || '-' || i.number AS key,i.title,selection.position
    FROM unnest($1::uuid[]) WITH ORDINALITY AS selection(id,position)
    JOIN issues i ON i.id=selection.id JOIN projects p ON p.id=i.project_id`;
  const {rows} = await client.query<WidgetRow>(
    selectIssueColumns(fields, source, locale) + ' ORDER BY q.position', [ids],
  );
  return {rows, total};
}

async function assigned(client: PoolClient, actor: Actor, plan: Plan, pageSize: number) {
  const parameter = '$' + (plan.values.length + 1);
  const source = plan.selectMatches('i.id,i.assignee_id,i.updated_at');
  const values = [...plan.values, actor.id];
  const {rows} = await client.query<WidgetRow & {matched: number}>(
    `SELECT p.key||'-'||i.number AS key,i.title,q.updated_at AS "updatedAt",${constantText('s', localeSql(actor.language))} AS status,q.matched
      FROM (SELECT a.id,a.updated_at,count(*) OVER ()::int AS matched FROM (${source}) a
        WHERE a.assignee_id=${parameter} ORDER BY a.updated_at DESC,a.id DESC LIMIT ${pageSize}) q
      JOIN issues i USING(id) JOIN projects p ON p.id=i.project_id JOIN issue_statuses s ON s.id=i.status_id
      ORDER BY q.updated_at DESC,q.id DESC`,
    values,
  );
  return {rows: rows.map(({matched: _matched, ...row}) => row), total: rows[0]?.matched ?? 0};
}

async function activity(client: PoolClient, plan: Plan, pageSize: number, actor: Actor, projectIds: string[], access: AccessService) {
  const values = [...plan.values];
  const user = '$' + values.push(actor.id);
  const projects = '$' + values.push(projectIds);
  const readable = bindQueryScope(access.accessibleProjects(actor, 'project.view', 'read'), value => '$' + values.push(value));
  const extensions = issueExtensionHistoryFilter(access, actor, values);
  const source = plan.selectMatches('i.id,i.author_id,i.created_at,i.project_id,i.type_id');
  const audience = `audience AS MATERIALIZED (
    SELECT id,permission_subjects(${user},id,false) AS tokens FROM unnest(${projects}::uuid[]) AS projects(id)
  ), readable_projects AS MATERIALIZED (${readable}),
  ${commentAudienceCte(user, `SELECT unnest(${projects}::uuid[]) AS project_id`)}`;
  const historyVisible = `(h.worklog_restriction IS NULL OR h.worklog_restriction=ANY(a.tokens))
    AND (h.reference_project_id IS NULL OR h.reference_project_id IN (SELECT id FROM readable_projects))
    AND ${commentHistoryAudienceSql('h','ca.keys')}
    AND h.field NOT IN ('link','parentId') AND (h.field NOT LIKE 'customFields.%' OR EXISTS (
      SELECT FROM customfield_definitions d WHERE d.id=CASE WHEN pg_input_is_valid(substr(h.field,14),'uuid')
        THEN substr(h.field,14)::uuid END AND customfield_visible(d,i.project_id,i.type_id)
    ))${extensions}`;
  const order = 'stamp DESC,event_id DESC';
  const system = '$' + values.push(systemActorName(actor.language));
  const page = `SELECT p.key || '-' || i.number AS key,i.title,page.stamp AS at,page.field,coalesce(u.name,${system}) AS actor
    FROM page JOIN issues i ON i.id=page.issue_id JOIN projects p ON p.id=i.project_id LEFT JOIN users u ON u.id=page.actor_id`;
  const preview = (limit: number) => client.query<{items: WidgetRow[]; scanned: number}>(`
    WITH ${audience}, recent AS MATERIALIZED (
      SELECT * FROM (
        (SELECT id AS event_id,id AS issue_id,author_id AS actor_id,created_at AS stamp,
          'created' AS field,false AS history,false AS comment
         FROM issues WHERE deleted_at IS NULL AND archived_at IS NULL
         ORDER BY stamp DESC NULLS LAST,event_id DESC LIMIT ${limit})
        UNION ALL
        (SELECT id,issue_id,actor_id,created_at,field,true,false FROM issue_history
         ORDER BY created_at DESC,id DESC LIMIT ${limit})
        UNION ALL
        (SELECT id,issue_id,author_id,created_at,'comment',false,true FROM issue_comments
         ORDER BY created_at DESC,id DESC LIMIT ${limit})
      ) candidates ORDER BY ${order} LIMIT ${limit}
    ), page AS (
      SELECT recent.* FROM recent JOIN (
        SELECT * FROM (${source}) matches WHERE id=ANY(ARRAY(SELECT issue_id FROM recent))
      ) i ON i.id=recent.issue_id
      JOIN comment_audience ca ON ca.project_id=i.project_id
      LEFT JOIN audience a ON a.id=i.project_id
      LEFT JOIN issue_history h ON recent.history AND h.id=recent.event_id AND h.issue_id=i.id
      LEFT JOIN issue_comments c ON recent.comment AND c.id=recent.event_id AND c.issue_id=i.id
      WHERE (NOT recent.history OR (h.id IS NOT NULL AND a.id IS NOT NULL AND ${historyVisible}))
        AND (NOT recent.comment OR (c.id IS NOT NULL AND ${commentAudienceSql('c','ca.keys')}))
      ORDER BY ${order} LIMIT ${pageSize}
    )
    SELECT (SELECT count(*)::int FROM recent) AS scanned,
      coalesce((SELECT jsonb_agg(output) FROM (${page} ORDER BY page.${order}) output),'[]') AS items`, values);
  // A burst can fill the recent window with events that the filter excludes.
  // Expand the indexed window once before scanning the entire matching set.
  for (const limit of [32 * pageSize, 160 * pageSize]) {
    const {rows: [result]} = await preview(limit);
    if (result!.items.length === pageSize || result!.scanned < limit)
      return result!.items.map(item => ({...item, at: new Date(String(item.at)).toISOString()}));
  }

  // A sparse filter may need older events. The fallback reads the full
  // matching set once and limits each event source before hydrating the page.
  await preferDashboardHeap(client, plan);
  const {rows} = await client.query<WidgetRow>(`
    WITH ${audience}, matched AS MATERIALIZED (${source}), recent AS (
      (SELECT id AS event_id,id AS issue_id,author_id AS actor_id,created_at AS stamp,'created' AS field
       FROM matched ORDER BY ${order} LIMIT ${pageSize})
      UNION ALL
      (SELECT h.id,h.issue_id,h.actor_id,h.created_at,h.field FROM issue_history h JOIN matched i ON i.id=h.issue_id
       JOIN audience a ON a.id=i.project_id JOIN comment_audience ca ON ca.project_id=i.project_id
       WHERE ${historyVisible} ORDER BY h.created_at DESC,h.id DESC LIMIT ${pageSize})
      UNION ALL
      (SELECT c.id,c.issue_id,c.author_id,c.created_at,'comment' FROM issue_comments c JOIN matched m ON m.id=c.issue_id
       JOIN comment_audience ca ON ca.project_id=m.project_id WHERE ${commentAudienceSql('c','ca.keys')}
       ORDER BY c.created_at DESC,c.id DESC LIMIT ${pageSize})
    ), page AS (SELECT * FROM recent ORDER BY ${order} LIMIT ${pageSize})
    ${page} ORDER BY page.${order}`, values);
  return rows;
}

const unavailableWidget = () => new ApiError(503, 'DASHBOARD_WIDGET_UNAVAILABLE', 'Widget could not be loaded');

function widgetError(id: string, error: unknown, locale?: AppLocale): DashboardWidgetData {
  if (error instanceof ApiError) {
    const { error: { code, message } } = error.localized(locale);
    if (error.getStatus() < 500 || code === 'DASHBOARD_WIDGET_UNAVAILABLE')
      return {id, rows: [], projectIds: [], error: {status: error.getStatus(), code, message}};
  }
  Logger.error('Dashboard gadget query failed', Widgets.name);
  return {id, rows: [], projectIds: [], error: {status: 500, code: 'INTERNAL_ERROR', message: 'Gadget could not be loaded'}};
}

@Injectable()
export class Widgets {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
    @Inject(ExternalLinks) private readonly links: ExternalLinks,
    @Inject(Dashboards) private readonly dashboards: Dashboards,
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
  ) {}

  private async execute(
    actor: Actor, widget: DashboardWidget, client: PoolClient, prepare: Prepare, month?: string, exporting = false,
  ): Promise<DashboardWidgetData> {
    const {id, source} = widget;
    const agile = {access: this.access, config: this.config, sprints: this.sprints};
    if (widget.kind === 'unavailable') throw notFound();
    if (!source) {
      if (exporting) throw exportProhibited();
      const data = await personalGadget(client, actor, widget, this.access, this.filters)
        ?? await agileGadget(client, actor, widget, agile, prepare);
      if (data) return {id, ...data};
      throw new ApiError(400, 'INVALID_INPUT', 'Unsupported dashboard gadget');
    }

    if (source.kind === 'page') {
      const pages = await this.links.projectPages(actor, [source], client);
      const page = pages.get(source.projectId + '/' + source.id);
      if (exporting) return page ? {id, rows: [], projectIds: []} : widgetError(id, notFound(), actor.language);
      if (!page) throw notFound();
      return {id, page, rows: [], projectIds: [source.projectId]};
    }

    const query = source.kind === 'tql' ? {q: source.q, projectId: null}
      : (await this.filters.readableTexts(actor, [source.id], client)).get(source.id);
    if (!query || actor.readProjectId && query.projectId && query.projectId !== actor.readProjectId) throw notFound();
    const reader = query.projectId ? {...actor, readProjectId: query.projectId} : actor;
    const plan = await prepare(query.q, reader, {page: widget.kind === 'results'});
    const projects = this.access.accessibleProjects(reader, 'project.view', 'read');
    if (exporting && (await this.search.exportPolicy(client, reader, plan)).scope !== 'full') throw exportProhibited();
    if (exporting) await requireAnalyticsFields(client, customStatisticsReferences(widget).flatMap(field => statisticsFieldId(field) ?? []));
    const scope = plan.selectProjects(projects);
    const {rows: available} = await client.query<{id: string}>(scope.sql, scope.values);
    const projectIds = available.map(({id}) => id);
    const common = {id, projectIds};
    const projectCondition = reader.readProjectId && 'project = "' + reader.readProjectId + '"';

    if (isAggregate(widget)) {
      const fieldNames = widget.kind === 'labels' ? undefined : await readStatisticsFields(client, q => prepare(q, reader), widget);
      await preferDashboardHeap(client, plan);
      const [data] = await aggregates(client, plan, [widget], exporting ? exportableProjectReferences(projects) : projects, reader.language, reader, projectIds);
      if (widget.kind === 'labels') {
        for (const row of data!.rows) {
          row.searchQuery = plan.withCondition([projectCondition, 'labels = ' + JSON.stringify(row.label)].filter(Boolean).join(' AND '));
        }
      }
      return {...common, ...data!, ...(fieldNames && {fieldNames})};
    }

    switch (widget.kind) {
      case 'results':
        return {...common, ...await table(this.db, client, plan, widget.fields, widget.pageSize ?? defaultPageSize, reader.language), searchQuery: projectCondition ? plan.withCondition(projectCondition) : query.q};
      case 'assigned':
        return {
          ...common, ...await assigned(client, actor, plan, widget.pageSize ?? defaultPageSize),
          searchQuery: plan.withCondition([projectCondition, 'assignee = currentUser()'].filter(Boolean).join(' AND ')),
        };
      case 'activity':
        return {...common, rows: await activity(client, plan, widget.pageSize ?? defaultPageSize, reader, projectIds, this.access)};
      case 'inProgress':
      case 'voted':
      case 'watched': {
        const condition = personalConditions[widget.kind];
        const restricted = await prepare(plan.withCondition(condition), reader, {page: true});
        return {
          ...common, ...await table(this.db, client, restricted, ['key','title','status','updatedAt'], widget.pageSize ?? defaultPageSize, reader.language),
          searchQuery: plan.withCondition([projectCondition, condition].filter(Boolean).join(' AND ')),
        };
      }
      case 'calendar': {
        const candidates = plan.selectProjects(this.access.possibleIssueProjects(reader));
        const {rows} = await client.query<{id: string}>(candidates.sql, candidates.values);
        const issueProjectIds = [...new Set(rows.map(({id}) => id))];
        return {...common, ...await calendarGadget(client, widget, plan, projectIds, issueProjectIds, month)};
      }
      default: {
        const rows = await analyticalGadget(client, plan, widget, reader, projectIds);
        if (rows) return {...common, rows};
        throw new ApiError(400, 'INVALID_INPUT', 'Unsupported dashboard gadget');
      }
    }
  }

  async dashboard(actor: Actor, id: string, signal: AbortSignal): Promise<DashboardData> {
    const dashboard = await this.dashboards.findWithin(actor, id, gadgetLockTimeout).catch((error: unknown) => {
      throw (error as {code?: unknown}).code === '55P03' ? unavailableWidget() : error;
    });
    const pending = dashboard.widgets.entries();
    const widgets: DashboardWidgetData[] = [];
    await Promise.all(Array.from({length: Math.min(gadgetSlots, dashboard.widgets.length)}, async () => {
      for (const [index, widget] of pending) {
        try {
          widgets[index] = await this.widget(actor, id, widget.id, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          widgets[index] = widgetError(widget.id, error, actor.language);
        }
      }
    }));
    const projectIds = [...new Set(widgets.flatMap(widget => widget.projectIds))].sort();
    return {widgets, projectIds};
  }

  widget(actor: Actor, id: string, widgetId: string, signal: AbortSignal, month?: string) {
    return this.gadgetSnapshot(actor, id, widgetId, signal, 'gadget', (client, prepare, reader, widget) => {
      if (month && widget.kind !== 'calendar')
        throw new ApiError(400, 'INVALID_INPUT', 'Month is only available for calendar gadgets');
      return this.execute(reader, widget, client, prepare, month);
    });
  }

  favoriteCount(actor: Actor, id: string, widgetId: string, filterId: string, signal: AbortSignal) {
    return this.gadgetSnapshot(actor, id, widgetId, signal, 'gadget-count', async (client, prepare, reader, widget) => {
      if (widget.kind !== 'favoriteFilters' || widget.showIssueCount === false) throw notFound();
      const count = await countFavoriteFilter(client, this.access, this.filters, prepare, reader, filterId);
      if (!count) throw notFound();
      return count;
    });
  }

  private async gadgetSnapshot<T>(
    actor: Actor, id: string, widgetId: string, signal: AbortSignal, workload: 'gadget' | 'gadget-count',
    read: (client: PoolClient, prepare: Prepare, reader: Actor, widget: DashboardWidget) => Promise<T>,
  ) {
    try {
      return await this.search.matchSnapshot(actor, async (client, prepare) => {
        const dashboard = await this.dashboards.find(actor, id, client);
        const reader = dashboard.share.kind === 'public' && dashboard.share.id ? {...actor, readProjectId: dashboard.share.id} : actor;
        const widget = dashboard.widgets.find(widget => widget.id === widgetId);
        if (!widget) throw notFound();
        return read(client, prepare, reader, widget);
      }, signal, workload);
    } catch (error) {
      if (error instanceof ApiError) {
        const status = error.getStatus();
        const {error: {code}} = error.getResponse() as {error: {code: string}};
        if (status === 403 || status === 404) throw notFound();
        if (status === 429 || code === 'TQL_LOCK_TIMEOUT' || workload === 'gadget-count' && code === 'TQL_TIMEOUT')
          throw unavailableWidget();
      }
      throw error;
    }
  }

  exportDashboard(actor: Actor, id: string, signal: AbortSignal) {
    return this.search.matchSnapshot(actor, async (client, prepare) => {
      const dashboard = await this.dashboards.find(actor, id, client);
      const projectId = dashboard.share.kind === 'project' || dashboard.share.kind === 'public' ? dashboard.share.id : undefined;
      if (projectId) await requireAnalyticsProjects(client, {sql: 'SELECT $1::uuid AS id', values: [projectId]});
      const reader = dashboard.share.kind === 'public' && projectId ? {...actor, readProjectId: projectId} : actor;
      const widgets: DashboardWidgetData[] = [];
      for (const widget of dashboard.widgets) widgets.push(await this.execute(reader, widget, client, prepare, undefined, true));
      return dashboardDocument(dashboard, widgets, await analyticsLocale(client, actor.id));
    }, signal);
  }
}
