import {Controller, Get, Inject, Req} from '@nestjs/common';
import {
  weekStartFor, worklogTimesheetQuerySchema, worklogTimesheetSchema,
  type AppLocale, type RegionalFormats, type WorklogTimesheet,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, Require, visibleIssues, type ActorRequest} from '../../core';
import {ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {worklogEntryProject, worklogEntryProjectJoin} from './read-model';

type Week = Pick<WorklogTimesheet, 'week' | 'zone' | 'days'>;
type Totals = Pick<WorklogTimesheet, 'dayTotals' | 'totalSeconds'>;
type TimesheetRow = WorklogTimesheet['items'][number] & {
  number: number; projectKey: string; weekSeconds: number; dayTotals: number[];
};

const orderedTasks = {keys: [{column: 'projectKey'}, {column: 'number'}], id: {column: 'id'}} as const;
const seconds = (filter = '') => `coalesce(sum(l.seconds)${filter},0)::float8`;
const weekSeconds = (filter = '') => `coalesce(sum(sum(l.seconds)${filter}) OVER (),0)::float8`;
const byDay = (aggregate: (filter: string) => string) =>
  'ARRAY[' + Array.from({length: 7}, (_, day) => aggregate(` FILTER (WHERE l.day=${day})`)).join(',') + ']';

function weekContaining(day: string, zone: string, first: number): Week {
  const date = new Date(day);
  const precedingDays = (date.getUTCDay() - first + 7) % 7;
  const dayMs = 86_400_000;
  const start = +date - dayMs * precedingDays;
  if (start < Date.parse('0001-01-01') || start > Date.parse('9999-12-25'))
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid timesheet week');
  const days = Array.from({length: 7}, (_, index) => new Date(start + dayMs * index).toISOString().slice(0, 10));
  return {week: days[0]!, zone, days};
}

@Controller('worklog/timesheet')
export class WorklogTimesheetController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Get()
  @Require('worklog.timesheet.read')
  @ApiResponse(worklogTimesheetSchema)
  get(@Req() req: ActorRequest, @ApiQuery(worklogTimesheetQuerySchema) input: unknown): Promise<WorklogTimesheet> {
    const {projectId, week: date, ...page} = parse(worklogTimesheetQuerySchema, input);
    const actor = req.actor;
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (projectId && !await this.access.can(actor, 'project.view', {projectId}, client, 'read'))
        throw new ApiError(404, 'NOT_FOUND', 'Project not found');
      const {rows: [account]} = await client.query<{
        day: string; zone: string; language: AppLocale; first: RegionalFormats['firstDayOfWeek'] | null;
      }>(
        `SELECT coalesce($2::date,(now() AT TIME ZONE account.zone)::date)::text AS day,
            account.zone,account.language,account.first
           FROM (
             SELECT coalesce(time_zone,admin_site_setting_text('timeZone')) AS zone,
               localization_user_language(coalesce(language_preference,language),language_inherited) AS language,
               coalesce(regional_formats,admin_site_setting('regionalFormats'))->'firstDayOfWeek' AS first
             FROM users WHERE id=$1 AND active
           ) account`,
        [actor.id, date ?? null],
      );
      if (!account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
      const week = weekContaining(account.day, account.zone, weekStartFor(account.language, account.first ?? 'locale'));

      const scope = visibleIssues(this.access, actor);
      const values: unknown[] = [...scope.values];
      const person = '$' + values.push(actor.id);
      const start = '$' + values.push(week.week);
      const zone = '$' + values.push(week.zone);
      const project = '$' + values.push(projectId ?? null);
      const entryProject = worklogEntryProject('w');
      // Use the author/date index before checking access. A project audience is shared
      // by every restricted entry in the week, including multiple entries on one issue.
      const weekly = `WITH candidates AS MATERIALIZED (
          SELECT w.issue_id,${entryProject} AS project_id,w.restriction,w.seconds,
            (w.started_at AT TIME ZONE ${zone})::date-${start}::date AS day
          FROM worklog_entries w ${worklogEntryProjectJoin('w')}
          WHERE w.author_id=${person} AND w.started_at>=(${start}::date::timestamp AT TIME ZONE ${zone})
            AND w.started_at<((${start}::date+7)::timestamp AT TIME ZONE ${zone})
            AND (${project}::uuid IS NULL OR ${entryProject}=${project})
        ), audiences AS MATERIALIZED (
          SELECT a.project_id,unnest(permission_subjects(${person},a.project_id,false)) AS token
          FROM (SELECT DISTINCT project_id FROM candidates WHERE restriction IS NOT NULL) a
        ), logged AS MATERIALIZED (
          SELECT w.issue_id,w.day,sum(w.seconds) AS seconds FROM candidates w
          WHERE w.restriction IS NULL OR (w.project_id,w.restriction) IN (SELECT project_id,token FROM audiences)
          GROUP BY w.issue_id,w.day
        ), readable AS (
          SELECT i.id,i.project_id,i.number,i.title FROM (${scope.sql}) i
          WHERE i.id=ANY(ARRAY(SELECT DISTINCT issue_id FROM logged))
        ) `;
      const matching = 'FROM logged l JOIN readable i ON i.id=l.issue_id';
      // Statistics may underestimate both sides after an import. Join the
      // weekly set at once instead of probing the materialized logs for each issue.
      await client.query('SET LOCAL enable_nestloop=off');
      const result = await queryPage<TimesheetRow>(this.db, {
        with: weekly,
        cursorContext: JSON.stringify(['worklog.timesheet', actor.id, projectId ?? null, week.week]),
        sql: `SELECT i.id,p.key||'-'||i.number AS key,p.key AS "projectKey",i.number,i.title,i.project_id AS "projectId",
            ${byDay(seconds)} AS seconds,${seconds()} AS "totalSeconds",
            ${byDay(weekSeconds)} AS "dayTotals",${weekSeconds()} AS "weekSeconds"
          ${matching} JOIN projects p ON p.id=i.project_id
          GROUP BY i.id,i.project_id,i.number,i.title,p.key`,
        values,
      }, page, orderedTasks, client);
      const first = result.items[0];
      const totals = first ? {dayTotals: first.dayTotals, totalSeconds: first.weekSeconds} : (await client.query<Totals>(
        weekly + `SELECT ${byDay(seconds)} AS "dayTotals",${seconds()} AS "totalSeconds" ${matching}`, values,
      )).rows[0]!;
      return {
        ...week, ...totals, nextCursor: result.nextCursor,
        items: result.items.map(({number: _number, projectKey: _key, dayTotals: _days, weekSeconds: _seconds, ...row}) => row),
      };
    });
  }
}
