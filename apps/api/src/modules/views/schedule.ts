import {Controller, Get, HttpCode, Inject, Param, Patch, Req} from '@nestjs/common';
import {
  calendarDateChangeSchema, calendarQuerySchema, pageResultSchema, scheduleEntrySchema, scheduleFiltersSchema,
  type Actor, type ScheduleEntry,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, Require, parse, visibleIssues, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {Issues, staleIssueEdit} from '../issues';

type DateRange = Pick<z.infer<typeof calendarQuerySchema>, 'from' | 'to'>;
type ScheduleFilters = z.infer<typeof scheduleFiltersSchema>;
const issueKey = "p.key || '-' || i.number";
const scheduleStart = 'LEAST(i.start_date,i.due_date)';
const emptyQuery = z.object({}).strict();

@Controller('projects/:projectId/views/calendar')
@Require('issue.view', 'projectId')
export class ScheduleController {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
    @Inject(Issues) private readonly issues: Issues,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(scheduleEntrySchema))
  calendar(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiQuery(calendarQuerySchema) input: unknown) {
    const {from, to, ...filters} = parse(calendarQuerySchema, input);
    return this.page(req.actor, project, filters, {from, to});
  }

  @Get('unscheduled')
  @ApiResponse(pageResultSchema(scheduleEntrySchema))
  unscheduled(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiQuery(scheduleFiltersSchema) input: unknown) {
    return this.page(req.actor, project, parse(scheduleFiltersSchema, input));
  }

  @Patch(':issueKey/dates')
  @HttpCode(204)
  @Require('issue.edit', 'issueKey')
  @ApiAdditionalResponse(400, 403, 404, 409)
  async changeDates(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown,
    @ApiBody(calendarDateChangeSchema) input: unknown) {
    parse(emptyQuery, query);
    const {expected, dueDate, startDate} = parse(calendarDateChangeSchema, input);
    const {issueId, projectId} = req.scope!;
    await this.issues.update(req.actor, {id: issueId!}, {
      ...(dueDate !== undefined && {dueDate}),
      ...(startDate !== undefined && {extensions: {startDate}}),
    }, {omitDetails: true, checkCurrent: async (current, {client}) => {
      if (current.projectId !== projectId)
        throw new ApiError(404, 'NOT_FOUND', 'Work item not found');
      const {rows: [stored]} = await client.query<{startDate: string | null; dueDate: string | null}>(
        'SELECT start_date::text AS "startDate",due_date::text AS "dueDate" FROM issues WHERE id=$1', [current.id]);
      // The calendar compares the dates it showed, so an edit of another field does not block a move.
      if (!stored || stored.startDate !== expected.startDate || stored.dueDate !== expected.dueDate)
        throw staleIssueEdit();
    }});
  }

  private async page(actor: Actor, projectId: string, page: ScheduleFilters, range?: DateRange) {
    const scope = visibleIssues(this.access, actor);
    const values: unknown[] = [...scope.values];
    const bind = (value: unknown) => '$' + values.push(value);
    const filters = [`i.project_id=${bind(projectId)}`];
    if (range) {
      filters.push('i.due_date IS NOT NULL',
        `daterange(${scheduleStart},i.due_date,'[]') && daterange(${bind(range.from)}::date,${bind(range.to)}::date,'[]')`);
    } else filters.push('i.due_date IS NULL');
    if (page.statusId) filters.push('i.status_id=' + bind(page.statusId));
    if (page.priorityId) filters.push('i.priority_id=' + bind(page.priorityId));
    if (page.assigneeId) filters.push(page.assigneeId === 'unassigned' ? 'i.assignee_id IS NULL' : 'i.assignee_id=' + bind(page.assigneeId));
    if (page.q) {
      const pattern = bind('%' + page.q.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_') + '%');
      filters.push(`(i.title ILIKE ${pattern} OR (${issueKey}) ILIKE ${pattern})`);
    }
    const order = range ? scheduleStart : 'i.number';
    const direction = range ? 'asc' : 'desc';
    const result = await queryPage<ScheduleEntry & {sortValue: Date | number}>(this.db, {
      sql: `SELECT i.id,${issueKey} AS key,i.title,i.start_date::text AS "startDate",i.due_date::text AS "dueDate",
        s.name AS status,s.category,${order} AS "sortValue"
        FROM (${scope.sql}) i JOIN projects p ON p.id=i.project_id JOIN issue_statuses s ON s.id=i.status_id
        WHERE ${filters.join(' AND ')}`,
      values,
      cursorContext: JSON.stringify(['project-calendar', actor.id, projectId, range, page.statusId, page.priorityId, page.assigneeId, page.q]),
    }, page, {keys: [{column: 'sortValue', direction}], id: {column: 'id', direction}});
    return {...result, items: result.items.map(({sortValue: _, ...item}) => item)};
  }
}
