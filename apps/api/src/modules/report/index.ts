import {ApiAdditionalResponse, ApiMediaType, ApiParam, ApiQuery, ApiResponse, ApiResponseMedia} from '../../core/api-schema';
import { Catch, Controller, Get, Inject, Injectable, Module, Req, Res, UseFilters, type ArgumentsHost } from '@nestjs/common';
import {
  boardIdSchema, pageResultSchema, projectReportResponseSchema, reportGroupIssueQuerySchema, reportGroupIssueSchema,
  reportQueryParametersSchema, reportQuerySchema, statisticsFieldId, type Actor, type DashboardWidgetData,
  type GroupByReport, type IssueStatusCategory, type ProjectReport, type ReportGroupIssue, type ReportGroupIssueQuery,
  type ReportIssueFilters, type ReportQuery, type WorklogReport,
} from '@taskcup/shared';
import { AccessService, ApiError, ApiFilter, Database, parse, Require, UnscopedParams, visibleIssues, type ActorRequest } from '../../core';
import { chargeRead, ManualReadQuota } from '../../core/api-admission';
import { queryPage } from '../../core/pagination';
import type { PoolClient } from 'pg';
import type {Response} from 'express';
import {z} from 'zod';
import { ClientSignal, featureModule as QueryModule, QueryBusyFilter, QueryService, SavedFilters } from '../query';
import { BoardConfig, BoardSprints, featureModule as BoardsModule } from '../boards';
import { aggregates, readStatisticsFields, statisticsGroupRows } from '../dashboard';
import {
  analyticsDownload, analyticsFormatSchema, analyticsLocale, analyticsRepresentations,
  exportableProjectReferences, reportDocument, requireAnalyticsFields, requireAnalyticsProjects, requireLiveExportActor,
} from '../export';
import { readReportColumns } from './board-columns';
import { readCalendar, calendarCustomDate, readReleaseMarkers } from './calendar';
import { burndown, burnup, sprintGroups, velocity } from './calculations';
import { reportEstimation } from './estimation';
import { SavedReportFilterObservations } from './filter-observations';
import { readControl, readFlow, reportDays } from './flow';
import { collectionGroupIssueRows, reportGroupPlan } from './group-fields';
import { addRevision, type StatusCategories } from './history';
import {reportProvider, type ReportProviderContext} from './providers';
import { SavedReports, SavedReportsController } from './saved';
import { readScopeReport } from './scope-reports';
import { aggregateReportRows, baseReportRows, scopeReportRows, type ReportRows } from './scope';
import { readMemberships, readSprints, reportProjectPredicate } from './sprints';
import { workingDayBurnup, workingDayGuide } from './working-days';

type Clock = {zone: string; now: number};
type BoardContext = Clock & {board: Awaited<ReturnType<BoardConfig['readable']>>};
type Prepare = ReportProviderContext['prepare'];
const analyticsQuery = reportQueryParametersSchema.extend({format: analyticsFormatSchema});
const requestedAnalyticsFormat = z.object({format: analyticsFormatSchema}).passthrough();

function worklogReport(report: ProjectReport): report is WorklogReport {
  return 'nextCursor' in report;
}

async function collectWorklogPages(provider: NonNullable<ReturnType<typeof reportProvider>>, context: ReportProviderContext, query: ReportQuery) {
  if (!('limit' in query)) return provider(context, query);
  const first = await provider(context, {...query, limit: 100});
  if (!worklogReport(first)) return first;
  const items: WorklogReport['items'][number][] = [...first.items];
  const assignees = new Map(first.kind === 'versionWorkload'
    ? first.assignees.map(row => [row.assignee?.id ?? null, row]) : []);
  let cursor = first.nextCursor;
  while (cursor && items.length < 1000) {
    const page = await provider(context, {...query, limit: 100, cursor});
    if (!worklogReport(page) || page.kind !== first.kind) throw new Error('Inconsistent report provider results');
    if (page.kind === 'versionWorkload')
      for (const row of page.assignees) assignees.set(row.assignee?.id ?? null, row);
    items.push(...page.items);
    cursor = page.nextCursor;
  }
  return {
    ...first, items, nextCursor: cursor,
    ...(first.kind === 'versionWorkload' && {assignees: [...assignees.values()]}),
  } as WorklogReport;
}

async function groupProgress(client: PoolClient, rows: DashboardWidgetData['rows']): Promise<GroupByReport['groups']> {
  const samples = rows.map(row => Array.isArray(row.samples) ? row.samples : []);
  const ids = [...new Set(samples.flat())];
  const {rows: issues} = await client.query<GroupByReport['groups'][number]['issues'][number]>(
    `SELECT i.id,p.key || '-' || i.number AS key,i.title FROM issues i JOIN projects p ON p.id=i.project_id
     WHERE i.id=ANY($1::uuid[])`, [ids],
  );
  const index = new Map(issues.map(issue => [issue.id, issue]));
  return rows.map((row, position) => ({
    value: typeof row.label === 'string' ? row.label : null, total: Number(row.count), completed: Number(row.completed),
    issues: (samples[position] ?? []).flatMap(id => index.get(id) ?? []),
  }));
}

@Injectable()
class Reports {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
  ) {}

  get(actor: Actor, boardId: string, query: ReportQuery, signal: AbortSignal): Promise<ProjectReport> {
    const filtered = query.quickFilterId || query.epicId || ('versionId' in query && query.versionId) ||
      ('filterId' in query && query.filterId);
    const snapshot = reportProvider(query.kind) || query.kind === 'distribution' || query.kind === 'matrix' ||
      query.kind === 'groupBy' || query.kind === 'epicReport' || query.kind === 'epicBurndown' ||
      query.kind === 'releaseBurndown' || query.kind === 'versionReport' || 'interval' in query ||
      filtered || query.kind === 'flow' || query.kind === 'control';
    if (snapshot) {
      return this.search.matchSnapshot(actor, async (client, prepare) =>
        this.load(client, actor, query, await this.board(client, actor, boardId), prepare), signal);
    }
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return this.read(client, actor, query, await this.board(client, actor, boardId));
    });
  }

  exportReport(actor: Actor, boardId: string, query: ReportQuery, signal: AbortSignal) {
    return this.search.matchSnapshot(actor, async (client, prepare) => {
      const context = await this.board(client, actor, boardId);
      const report = await this.load(client, actor, query, context, prepare, true);
      return reportDocument(report, context.board.name, await analyticsLocale(client, actor.id));
    }, signal);
  }

  private async load(client: PoolClient, actor: Actor, query: ReportQuery, context: BoardContext, prepare: Prepare,
    exporting = false): Promise<ProjectReport> {
    const {board, zone, now} = context;
    const projectId = board.filterId ? null : board.projectId;
    if (exporting) await this.requireExport(client, actor, query, projectId,
      board.filterId ? await this.config.matchedRows(actor, board, client) : undefined);
    const references = this.access.accessibleProjects(actor, 'project.view', 'read');
    const projectReferences = exporting ? exportableProjectReferences(references) : references;
    const provider = reportProvider(query.kind);
    if (provider) {
      const matched = await scopeReportRows(client, this.access, this.config, this.search, this.filters, actor, board, {
        quickFilterId: query.quickFilterId, epicId: query.epicId,
      });
      let boardIssues;
      if (matched) {
        const values: unknown[] = [];
        const bind = (value: unknown) => '$' + values.push(value);
        const sql = baseReportRows(this.access, actor, projectId, matched)(bind);
        boardIssues = {sql, values};
      }
      const inputs = {actor, projectId: board.projectId, multiProject: Boolean(board.filterId),
        boardIssues, client, db: this.db, access: this.access, prepare};
      return exporting ? collectWorklogPages(provider, inputs, query) : provider(inputs, query);
    }
    if (query.kind === 'distribution' || query.kind === 'matrix' || query.kind === 'groupBy') {
      const statisticsPlan = await this.statisticsPlan(client, actor, board, query, query.kind === 'groupBy');
      const grouping = query.kind === 'groupBy' ? reportGroupPlan(statisticsPlan,query.field,this.access,actor) : undefined;
      const reportPlan = grouping ?? statisticsPlan;
      const widget = query.kind === 'groupBy'
        ? {id: board.id, kind: 'distribution' as const, field: grouping!.field, progress: true}
        : {id: board.id, ...query};
      const fieldNames = await readStatisticsFields(client, prepare, widget);
      if (exporting) await requireAnalyticsFields(client, (query.kind === 'matrix' ? [query.first, query.second] : [query.field])
        .flatMap(field => field.startsWith('cf[') ? statisticsFieldId(field as Parameters<typeof statisticsFieldId>[0]) ?? [] : []));
      if (reportPlan.heapOrder)
        await client.query('SET LOCAL enable_indexscan=off; SET LOCAL enable_bitmapscan=off');
      // A newly imported membership table can still be estimated at zero rows.
      if (grouping?.collectionJoin)
        await client.query('SET LOCAL enable_nestloop=off');
      const [data] = await aggregates(client, reportPlan, [widget], projectReferences, actor.language, actor);
      if (query.kind === 'groupBy') {
        if (reportPlan.heapOrder)
          await client.query('SET LOCAL enable_indexscan TO DEFAULT; SET LOCAL enable_bitmapscan TO DEFAULT');
        if (grouping?.collectionJoin)
          await client.query('SET LOCAL enable_nestloop TO DEFAULT');
        const groups = await groupProgress(client, data!.rows);
        return {kind: query.kind, field: query.field, truncated: data!.truncated ?? false, fieldNames: fieldNames ?? {}, groups};
      }
      const summary = {rows: data!.rows, truncated: data!.truncated, axes: data!.axes, fieldNames};
      return query.kind === 'distribution' ? {kind: query.kind, field: query.field, ...summary}
        : {kind: query.kind, first: query.first, second: query.second, ...summary};
    }
    if (query.kind === 'epicReport' || query.kind === 'epicBurndown' ||
        query.kind === 'releaseBurndown' || query.kind === 'versionReport') {
      const epicReport = query.kind === 'epicReport' || query.kind === 'epicBurndown';
      const matched = await scopeReportRows(client, this.access, this.config, this.search, this.filters, actor, board, {
        ...query, epicId: epicReport ? undefined : query.epicId, versionId: epicReport ? query.versionId : undefined,
      });
      const {rows} = await aggregateReportRows(client, this.access, actor, projectId, matched);
      return readScopeReport(client, actor, this.access, board, zone, now, query, rows);
    }
    if ('interval' in query) {
      const matched = await scopeReportRows(client, this.access, this.config, this.search, this.filters, actor, board, query);
      const field = query.kind === 'timeSince' && query.dateField.startsWith('cf[') ? query.dateField as `cf[${string}]` : undefined;
      if (field) await readStatisticsFields(client, prepare, {kind: 'distribution', field});
      if (exporting && field) await requireAnalyticsFields(client, [statisticsFieldId(field)!]);
      const customDate = field ? await calendarCustomDate(client, statisticsFieldId(field)!) : undefined;
      const rows = baseReportRows(this.access, actor, projectId, matched);
      if (!matched && query.kind === 'averageAge') await client.query('SET LOCAL enable_indexscan=off');
      const report = await readCalendar(client, query, zone, rows, customDate);
      if (query.kind === 'createdResolved' && query.versions !== 'none') {
        report.releaseMarkers = await readReleaseMarkers(client, query, board.projectId, projectId === null ? rows : undefined,
          projectReferences);
      }
      return report;
    }
    return this.read(client, actor, query, context, exporting);
  }

  private async requireExport(client: PoolClient, actor: Actor, query: ReportQuery, projectId: string | null, matched?: ReportRows) {
    if (projectId) await requireAnalyticsProjects(client, {sql: 'SELECT $1::uuid AS id', values: [projectId]});
    if (!matched && query.kind !== 'userWorkload') return;
    const visibility = matched ? undefined : visibleIssues(this.access, actor);
    const values: unknown[] = [...(visibility?.values ?? [])];
    const bind = (value: unknown) => '$' + values.push(value);
    const scope = matched?.(bind) ?? visibility!.sql;
    const reports = reportProjectPredicate(this.access, actor, null, bind);
    const person = query.kind === 'userWorkload'
      ? `AND i.assignee_id=${bind(query.userId)} AND i.resolution_id IS NULL
         AND i.status_id NOT IN (SELECT id FROM issue_statuses WHERE category='done')` : '';
    await requireAnalyticsProjects(client, {
      sql: `SELECT i.project_id AS id FROM (${scope}) i WHERE ${reports} ${person}`, values,
    });
  }

  private async requireSprintExport(client: PoolClient, actor: Actor, ids: string[], projectId: string | null, matched?: ReportRows) {
    if (!ids.length) return;
    const scope = matched ? undefined : visibleIssues(this.access, actor, true);
    const values: unknown[] = [...(scope?.values ?? [])];
    const bind = (value: unknown) => '$' + values.push(value);
    const visible = matched?.(bind) ?? scope!.sql;
    const sprints = bind(ids);
    const canReport = reportProjectPredicate(this.access, actor, projectId, bind, 'h.project_id');
    await requireAnalyticsProjects(client, {
      sql: `SELECT project_id AS id FROM board_sprints WHERE id=ANY(${sprints}::uuid[])
        UNION ALL
        SELECT possible.id FROM board_sprint_history h JOIN (${visible}) i ON i.id=h.issue_id
        CROSS JOIN LATERAL (VALUES (h.project_id), (i.project_id)) possible(id)
        WHERE h.sprint_id=ANY(${sprints}::uuid[]) AND ${canReport} AND i.archived_at IS NULL AND i.trash_root IS NULL`,
      values,
    });
  }

  groupIssues(actor: Actor, boardId: string, query: ReportGroupIssueQuery, signal: AbortSignal) {
    return this.search.matchSnapshot(actor, async (client, prepare) => {
      const plan = await this.statisticsPlan(client, actor, (await this.board(client, actor, boardId)).board, query);
      const group = reportGroupPlan(plan,query.field,this.access,actor);
      await readStatisticsFields(client, prepare, {kind: 'distribution', field: group.field});
      const rows = collectionGroupIssueRows(plan, query.field, query.value, this.access, actor)
        ?? statisticsGroupRows(group, group.field, query.value, this.access.accessibleProjects(actor,'project.view','read'), actor);
      const cursorContext = JSON.stringify(['report-group', boardId, query.field, query.value, query.filterId,
        query.epicId, query.versionId, [...(query.quickFilterId ?? [])].sort()]);
      const {items,nextCursor} = await queryPage<ReportGroupIssue & {number: number}>(
        this.db, {...rows,cursorContext}, query, {keys:[{column:'number'}],id:{column:'id'}}, client,
      );
      return {items: items.map(({id,key,title}) => ({id,key,title})), nextCursor};
    }, signal);
  }

  private async statisticsPlan(client: PoolClient, actor: Actor, board: BoardContext['board'], filters: ReportIssueFilters,
    aggregate = false) {
    const matched = await scopeReportRows(client, this.access, this.config, this.search, this.filters, actor, board, filters);
    const projectId = board.filterId ? null : board.projectId;
    const {rows, heapOrder} = aggregate ? await aggregateReportRows(client, this.access, actor, projectId, matched)
      : {rows: baseReportRows(this.access, actor, projectId, matched), heapOrder: false};
    const values: unknown[] = [];
    const sql = rows(value => '$' + values.push(value));
    return {values, heapOrder, projectId, selectMatches: (projection: string) => `SELECT ${projection} FROM (${sql}) i`};
  }

  private async board(client: PoolClient, actor: Actor, boardId: string) {
    const board = await this.config.readable(actor, boardId, client);
    if (board.filterId) {
      if (!await this.access.canInAnyProject(actor, 'report.view', 'read', client))
        throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    } else await this.access.requireProject(actor,'report.view',board.projectId,client);
    const {rows: [clock]} = await client.query<Clock>(
      `SELECT coalesce(u.time_zone,admin_site_setting_text('timeZone')) AS zone,
        floor(extract(epoch FROM transaction_timestamp())*1000)::float8 AS now
        FROM users u WHERE u.id=$1`, [actor.id],
    );
    return {board, ...clock!, zone: board.presentation?.calendar?.timeZone ?? clock!.zone};
  }

  private async read(client: PoolClient, actor: Actor, query: ReportQuery, {board, zone, now}: BoardContext,
    exporting = false): Promise<ProjectReport> {
    const projectId = board.filterId ? null : board.projectId;
    const matched = await scopeReportRows(client, this.access, this.config, this.search, this.filters, actor, board, query);
    const calendar = board.presentation?.calendar;
    const categories: StatusCategories = new Map();
    if (query.kind === 'control') {
      const allowed = this.access.accessibleProjects(actor, 'report.view', 'read');
      const values: unknown[] = projectId ? [projectId] : [...allowed.values];
      const projectFilter = projectId ? 'project_id=$1' : `project_id IN (SELECT id FROM (${allowed.sql}) projects)`;
      const {rows} = await client.query<{id: string; at: number; category: IssueStatusCategory}>(
        `SELECT status_id AS id,floor(extract(epoch FROM at)*1000)::float8 AS at,category
          FROM report_status_categories WHERE ${projectFilter} ORDER BY status_id,at`, values,
      );
      for (const {id,at,category} of rows) addRevision(categories,id,{at,value:category});
    }
    if (query.kind === 'flow' || query.kind === 'control') {
      const days = await reportDays(client,zone,query.from,query.to,calendar);
      // A newly imported project can still have zero estimated rows. For bulk replay,
      // prefer set joins over thousands of dependent index probes on that stale plan.
      await client.query("SET LOCAL enable_nestloop=off; SET LOCAL work_mem='16MB'");
      if (query.kind === 'flow') return readFlow(client,this.access,actor,board.id,projectId,days,zone,matched);
      const report = await readControl(client,this.access,actor,projectId,days,categories,matched,calendar);
      return calendar ? {...report, timeZone:zone} : report;
    }

    if (query.kind !== 'burndown' && query.kind !== 'burnup' && query.kind !== 'sprint' && query.kind !== 'velocity')
      throw new ApiError(400, 'INVALID_INPUT', 'Report is not available');
    if (board.kind !== 'scrum')
      throw new ApiError(400, 'SCRUM_BOARD_REQUIRED', 'Sprint reports are available on Scrum boards');
    const sprintId = 'sprintId' in query ? query.sprintId : undefined;
    const visibleSprints = await this.sprints.visibleIds(actor,board,client,sprintId ? undefined : 'completed',sprintId,matched);
    const sprints = await readSprints(client,visibleSprints,zone);
    if (sprintId && !sprints.length) throw new ApiError(404, 'NOT_FOUND', 'Sprint not found');
    if (exporting) await this.requireSprintExport(client, actor, sprints.map(({id}) => id), projectId, matched);
    const {unit, estimation, metric} = reportEstimation(board.presentation?.estimation,
      'unit' in query ? query.unit : undefined);
    const columns = await readReportColumns(client, board.id);
    const memberships = await readMemberships(client,this.access,actor,sprints,now,projectId,matched,
      columns, estimation, query.kind === 'burndown' || query.kind === 'burnup');
    if (query.kind === 'velocity') {
      return { kind: query.kind, ...metric, points: sprints.reverse().filter(s=>!s.importedCompletion || memberships.has(s.id)).map(({id,name,start}) => ({
        sprintId:id,name,...velocity(memberships.get(id) ?? [],start ?? now),
      })) };
    }
    const {id,start,stop,plannedStart,target,importedCompletion} = sprints[0]!;
    const members = memberships.get(id) ?? [];
    if (query.kind === 'sprint') return {kind:query.kind,sprintId:id,...metric,...sprintGroups(members,start ?? now)};
    if (importedCompletion && !members.length) {
      const empty={sprintId:id,unit,...metric,...(calendar && {timeZone:zone}),points:[]};
      return query.kind==='burnup'?{kind:query.kind,...empty,guideline:[]}:{kind:query.kind,...empty};
    }
    const end = stop ?? now;
    const idealStart = start === null ? now : plannedStart ?? start;
    const idealEnd = start === null ? end : Math.max(idealStart, target ?? end);
    if (query.kind === 'burnup') {
      const points = burnup(members, start ?? now, end, unit);
      const guideline = start === null || idealEnd <= idealStart ? [] : [
        {at: new Date(idealStart).toISOString(), completed: 0},
        {at: new Date(idealEnd).toISOString(), completed: points[0]!.scope},
      ];
      return {kind: query.kind, sprintId: id, unit, ...metric, ...(calendar && {timeZone:zone}), points,
        guideline: calendar ? await workingDayBurnup(client, calendar, guideline, points) : guideline};
    }
    const points = burndown(members,start ?? now,end,idealEnd,unit,idealStart);
    return {kind:query.kind,sprintId:id,...metric,unit,
      ...(calendar && {timeZone:zone}),points:calendar ? await workingDayGuide(client,calendar,points) : points};
  }
}

@Catch(ApiError)
class ReportScopeErrors extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    if (error.getStatus() === 404) {
      const body = error.getResponse() as {error: {message: string}};
      if (['Project not found', 'Resource not found'].includes(body.error.message))
        return super.catch(new ApiError(404, 'NOT_FOUND', 'Board not found'), host);
    }
    return super.catch(error, host);
  }
}

@Controller('boards/:boardId/reports')
@UseFilters(ReportScopeErrors, QueryBusyFilter)
class ReportsController {
  constructor(@Inject(Reports) private readonly reports: Reports,
    @Inject(AccessService) private readonly access: AccessService) {}

  @Get('group-issues')
  @Require('board.read')
  @ApiResponse(pageResultSchema(reportGroupIssueSchema))
  @UnscopedParams('boardId')
  groupIssues(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) id: string,
    @ApiQuery(reportGroupIssueQuerySchema) input: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    return this.reports.groupIssues(req.actor, parse(boardIdSchema,id), parse(reportGroupIssueQuerySchema,input), signal);
  }

  @Get()
  @Require('board.read')
  @ApiResponse(projectReportResponseSchema)
  @UnscopedParams('boardId')
  get(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(reportQueryParametersSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    return this.reports.get(req.actor,parse(boardIdSchema,boardId),parse(reportQuerySchema,input),signal);
  }

  @Get('export')
  @ManualReadQuota()
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiMediaType('image/png')
  @ApiResponseMedia(analyticsRepresentations)
  @ApiAdditionalResponse(403, 404, 422)
  async export(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiQuery(analyticsQuery) input: unknown, @Res({passthrough: true}) response: Response, @ClientSignal() signal: AbortSignal) {
    const {format, ...report} = parse(requestedAnalyticsFormat, input);
    const query = parse(reportQuerySchema, report);
    const id = parse(boardIdSchema, boardId);
    const document = await chargeRead(req,()=>this.reports.exportReport(req.actor,id,query,signal),{
      rows: value=>value.sections.reduce((total,section)=>total+section.rows.length,0),
    });
    return analyticsDownload(document, 'report-' + query.kind, format, response, signal,
      () => requireLiveExportActor(this.access, req, 'board.read'));
  }
}

@Module({
  imports:[QueryModule,BoardsModule],
  controllers:[ReportsController,SavedReportsController],
  providers:[Reports,SavedReports,SavedReportFilterObservations],
  exports:[SavedReportFilterObservations],
})
export class featureModule {}

export { SavedReportFilterObservations };
export { registerReportProvider, type ReportProviderContext } from './providers';
export { burndown, sprintGroups } from './calculations';
export { addRevision, type StatusCategories } from './history';
export { readMemberships, readSprints, reportProjectPredicate } from './sprints';
export { readReportColumns } from './board-columns';
export { reportEstimation } from './estimation';
