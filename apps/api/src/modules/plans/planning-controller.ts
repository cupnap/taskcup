import {Controller, Get, Header, HttpCode, Inject, Injectable, Post, Req, UseFilters} from '@nestjs/common';
import {
  localizedDateTimeFormat, localeDirection,
  boardCalendarSchema, idSchema, localizationText, planCapacitySchema, planScheduleRequestSchema, planScheduleResultSchema, tokenAllows,
  type Actor, type BoardCalendar, type Page, type PlanScheduleRequest, type PlanTeam,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, parse, ReadOnly, Require, UnscopedParams, type ActorRequest} from '../../core';
import {chargeRead,ManualReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {csvCell} from '../../core/csv';
import {positiveSetting} from '../../core/token-admission';
import {ClientSignal, QueryBusyFilter, QueryExecution} from '../query';
import {PlanEmbedSource} from './embed-source';
import {PlanResources} from './resources';
import {capacityFor, createSchedule, type PlanningCalendars} from './scheduling';
import {Plans, planNotFound} from './service';
import {PlanWorkItems} from './work-items';

const scenarioQuery = z.object({scenarioId:idSchema.optional()}).strict();
const empty = z.object({}).strict();

async function collect<T>(
  read: (page: {limit:number;cursor?:string}) => Promise<Page<T>>, max:number, signal?:AbortSignal,
) {
  let cursor: string | undefined;
  const items: T[] = [];
  do {
    signal?.throwIfAborted();
    const page = await read({limit:Math.min(100,max-items.length),cursor});
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && items.length < max);
  return {items,truncated:cursor !== undefined};
}

const htmlText = (text: string) => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;');

@Injectable()
export class PlanPlanning {
  private readonly maxCandidates = positiveSetting('PLAN_SCHEDULE_MAX_ROWS',5000);
  private readonly maxExport = positiveSetting('PLAN_EXPORT_MAX_ROWS',10000);

  constructor(
    @Inject(Plans) private readonly plans: Plans,
    @Inject(PlanResources) private readonly resources: PlanResources,
    @Inject(PlanWorkItems) private readonly workItems: PlanWorkItems,
    @Inject(QueryExecution) private readonly execution: QueryExecution,
    @Inject(PlanEmbedSource) private readonly embedSource: PlanEmbedSource,
  ) {}

  private items(actor:Actor,id:string,scenarioId:string|undefined,limit:number,signal:AbortSignal) {
    return collect(page => this.workItems.page(actor,id,{...page,scenarioId},signal),limit,signal);
  }

  private async calendars(teams:PlanTeam[]):Promise<PlanningCalendars> {
    const {rows:[settings]} = await this.plans.db.pool.query<{hours:number;days:number;zone:string}>(
      `SELECT hours_per_day::float8 AS hours,days_per_week::float8 AS days,
        admin_site_setting_text('timeZone') AS zone FROM worklog_settings WHERE singleton`,
    );
    const ids = teams.flatMap(({boardId}) => boardId ?? []);
    const {rows} = ids.length ? await this.plans.db.pool.query<{id:string;calendar:unknown}>(
      "SELECT id,presentation->'calendar' AS calendar FROM boards WHERE id=ANY($1::uuid[])",[ids],
    ) : {rows:[]};
    const boards = new Map<string,BoardCalendar>();
    for (const {id,calendar} of rows) {
      const parsed = boardCalendarSchema.safeParse(calendar);
      if (parsed.success) boards.set(id,parsed.data);
    }
    return {boards,hoursPerDay:settings?.hours ?? 8,site:{
      timeZone:settings?.zone ?? 'UTC',weekdays:Array.from({length:Math.ceil(settings?.days ?? 5)},(_,index) => index+1),holidays:[],
    }};
  }

  async capacity(actor:Actor,id:string,scenarioId:string|undefined,signal:AbortSignal) {
    const resources = await this.resources.get(actor,id,signal);
    const [items,calendars] = await Promise.all([
      this.workItems.capacityItems(actor,id,scenarioId,this.maxCandidates,resources.iterations.length > 0,signal),
      this.calendars(resources.teams),
    ]);
    return {truncated:items.truncated,iterations:capacityFor(resources,items.items,calendars)};
  }

  async schedule(actor:Actor,id:string,input:PlanScheduleRequest,signal:AbortSignal) {
    await this.plans.require(actor,id,undefined,'edit');
    if (!tokenAllows(actor,'plans.change',true)) throw new ApiError(403,'FORBIDDEN','Plan editing requires write access');
    const resources = await this.resources.get(actor,id,signal);
    const items = await this.items(actor,id,input.scenarioId,this.maxCandidates,signal);
    const links = await collect(page => this.workItems.dependencies(actor,id,{...page,scenarioId:input.scenarioId},signal),
      this.maxCandidates * 4,signal);
    // An incomplete dependency graph must not be presented as a safe schedule.
    if (links.truncated || items.truncated)
      throw new ApiError(422,'PLAN_TOO_LARGE','Narrow the work sources before auto-scheduling');
    const scope = new Set(items.items.map(({id}) => id));
    if (input.issueIds?.some(id => !scope.has(id.toLowerCase()))) throw planNotFound();
    return createSchedule(input,resources,items.items,links.items,await this.calendars(resources.teams),false);
  }

  async csv(actor:Actor,id:string,scenarioId:string|undefined,signal:AbortSignal) {
    const page = await this.items(actor,id,scenarioId,this.maxExport,signal);
    if (page.truncated) throw new ApiError(422,'PLAN_TOO_LARGE','Narrow the work sources before exporting');
    const projects = [...new Set(page.items.map(({projectId}) => projectId))];
    const {rows:blocked} = await this.plans.db.pool.query<{id:string}>(
      "SELECT id FROM policy_blocked_projects('export') AS id WHERE id=ANY($1::uuid[])", [projects],
    );
    if (blocked.length)
      throw new ApiError(403,'POLICIES_EXPORT_DENIED','Data policy prohibits exporting these issues');
    const rows = page.items.map(item => [item.key,item.title,item.status,item.type,item.assignee ?? '',item.team ?? '',
      item.targetDates.start ?? '',item.targetDates.end ?? '',item.start ?? '',item.end ?? '']);
    const body = [
      ['Key','Title','Status','Type','Assignee','Team','Target start','Target end','Timeline start','Timeline end'],
      ...rows,
    ].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    return {body,rows:rows.length};
  }

  exportPolicy(actor:Actor,id:string,signal:AbortSignal) {
    return this.execution.run(actor,async client => {
      const plan = await this.plans.require(actor,id,client);
      const scope = await this.workItems.workItemScope(client,actor,plan);
      const {rows:[state]} = await client.query<{allowed:boolean}>(
        `WITH blocked AS MATERIALIZED (SELECT policy_blocked_projects('export') AS id)
         SELECT NOT EXISTS (SELECT FROM blocked) OR NOT EXISTS (
           SELECT FROM (${scope.sql}) i JOIN blocked b ON b.id=i.project_id
         ) AS allowed`, [...scope.values],
      );
      return state!;
    }, 'interactive',signal);
  }

  async embed(actor:Actor,id:string,scenarioId:string|undefined,signal:AbortSignal) {
    const plan = await this.embedSource.read(actor,id,scenarioId,signal);
    const language = actor.language ?? 'en';
    const labels = ['issue','start','end'].map(key => localizationText(language, 'plans.embed.'+key)!);
    const openPlan = localizationText(language, 'plans.embed.open')!;
    const date = localizedDateTimeFormat(language,{dateStyle:'medium',timeZone:'UTC'});
    const format = (value:string|null) => value ? date.format(new Date(value + 'T00:00:00Z')) : '—';
    const rows = plan.items.map(item => `<tr><td>${htmlText(item.key + ' · ' + item.title)}</td>` +
      `<td>${htmlText(format(item.start))}</td><td>${htmlText(format(item.end))}</td></tr>`).join('');
    const headers = labels.map(label => `<th scope="col">${htmlText(label)}</th>`).join('');
    const body = `<!doctype html><html lang="${language}" dir="${localeDirection(language)}"><head><meta charset="utf-8"><title>${htmlText(plan.name)}</title>` +
      `</head><body><h1>${htmlText(plan.name)}</h1><table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody>` +
      `</table><p><a href="/plans/${id}" target="_blank" rel="noopener">${htmlText(openPlan)}</a></p></body></html>`;
    return {body,rows:plan.items.length};
  }
}

@Controller('plans/:planId')
@Require('plans.view')
@UseFilters(QueryBusyFilter)
export class PlanPlanningController {
  constructor(@Inject(PlanPlanning) private readonly planning: PlanPlanning) {}

  @Get('capacity')
  @UnscopedParams('planId')
  @ApiResponse(planCapacitySchema)
  @ApiAdditionalResponse(400,404,429)
  capacity(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiQuery(scenarioQuery) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    return this.planning.capacity(req.actor,parse(idSchema,id),parse(scenarioQuery,query).scenarioId,signal);
  }

  @Post('auto-schedule')
  @UnscopedParams('planId')
  @ReadOnly()
  @Require('plans.change')
  @HttpCode(200)
  @ApiResponse(planScheduleResultSchema)
  @ApiAdditionalResponse(400,404,422,429)
  schedule(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiBody(planScheduleRequestSchema) body:unknown,
    @ApiQuery(empty) query:unknown,@ClientSignal() signal:AbortSignal) {
    parse(empty,query);
    return this.planning.schedule(req.actor,parse(idSchema,id),parse(planScheduleRequestSchema,body),signal);
  }

  @Get('export.csv')
  @ManualReadQuota()
  @UnscopedParams('planId')
  @Header('Content-Type','text/csv; charset=utf-8')
  @Header('Content-Disposition','attachment; filename="plan.csv"')
  @Header('Cache-Control','private, no-store')
  @ApiMediaType('text/csv')
  @ApiResponse(z.string())
  @ApiAdditionalResponse(400,403,404,422,429)
  async csv(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiQuery(scenarioQuery) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    const planId = parse(idSchema,id);
    const {scenarioId} = parse(scenarioQuery,query);
    const result = await chargeRead(req,()=>this.planning.csv(req.actor,planId,scenarioId,signal),{rows:value=>value.rows});
    return result.body;
  }

  @Get('export-policy')
  @UnscopedParams('planId')
  @ApiResponse(z.object({allowed:z.boolean()}))
  @ApiAdditionalResponse(400,404,429)
  exportPolicy(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiQuery(empty) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    parse(empty,query);
    return this.planning.exportPolicy(req.actor,parse(idSchema,id),signal);
  }

  @Get('embed')
  @ManualReadQuota()
  @UnscopedParams('planId')
  @Header('Content-Type','text/html; charset=utf-8')
  @Header('Cache-Control','private, no-store')
  @ApiMediaType('text/html')
  @ApiResponse(z.string())
  @ApiAdditionalResponse(400,404,429)
  async embed(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiQuery(scenarioQuery) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    const planId = parse(idSchema,id);
    const {scenarioId} = parse(scenarioQuery,query);
    const result = await chargeRead(req,()=>this.planning.embed(req.actor,planId,scenarioId,signal),{rows:value=>value.rows});
    return result.body;
  }
}
