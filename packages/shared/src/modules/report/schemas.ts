import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck, optionalWithoutDefault} from '../../validation';
import { idSchema, pageSchema } from '../../common';
import { worklogReportQueries, worklogReportSchema, type WorklogReport } from '../worklog/schemas';
import { boardFiltersSchema } from '../board/schemas';
import type { SprintHistory } from '../sprint/schemas';
import type { BoardEstimation } from '../board/presentation';
import { customStatisticsFieldSchema, dashboardFieldSchema, type DashboardField, type DashboardWidgetData } from '../dashboard/schemas';

const localDate = z.string().date().refine(value => value >= '0001-01-01', 'Invalid calendar date');
const dateRange = { from: localDate, to: localDate };
export const reportUnitSchema = z.enum(['points', 'issues', 'board']);
const {quickFilterId} = boardFiltersSchema.shape;
const issueFilters = {quickFilterId, epicId: idSchema.optional(), versionId: idSchema.optional(), filterId: idSchema.optional()};
const worklogFilters = {quickFilterId, epicId: issueFilters.epicId};
export type ReportIssueFilters = z.output<z.ZodObject<typeof issueFilters>>;
export const calendarReportKinds = ['averageAge', 'createdResolved', 'recentlyCreated', 'resolutionTime', 'timeSince'] as const;
export const reportDateFields = ['created', 'updated', 'resolved', 'due'] as const;
export const reportDateFieldSchema = taskcupUnion([z.enum(reportDateFields), customStatisticsFieldSchema]);
export const reportIntervalSchema = z.enum(['day', 'week', 'month', 'quarter', 'year']);
export type ReportInterval = z.infer<typeof reportIntervalSchema>;
export const reportRangeDays = {day: 300, week: 1750, month: 7500, quarter: 22500, year: 36500} as const;
export function reportRangeLimit(interval?: ReportInterval) {
  return interval ? reportRangeDays[interval] : 366;
}
export const reportReleaseMarkerSchema = z.enum(['none', 'major', 'all']);
export const additionalReportGroupFields = ['fixVersions', 'affectedVersions', 'component', 'reporter', 'resolution', 'project'] as const;
export const reportGroupFieldSchema = taskcupUnion([dashboardFieldSchema, z.enum(additionalReportGroupFields)]);
export type ReportGroupField = z.output<typeof reportGroupFieldSchema>;
const calendar = {...dateRange, ...issueFilters, interval: reportIntervalSchema.default('day')};
const worklogQueries = [
  worklogReportQueries[0].extend(worklogFilters),
  worklogReportQueries[1].extend(worklogFilters),
  worklogReportQueries[2].extend(worklogFilters),
] as const;

export const reportQuerySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('burndown'), sprintId: idSchema, unit: reportUnitSchema.optional(), ...issueFilters }).strict(),
  z.object({ kind: z.literal('burnup'), sprintId: idSchema, unit: reportUnitSchema.optional(), ...issueFilters }).strict(),
  z.object({ kind: z.literal('velocity'), ...issueFilters }).strict(),
  z.object({ kind: z.literal('flow'), ...dateRange, ...issueFilters }).strict(),
  z.object({ kind: z.literal('sprint'), sprintId: idSchema, ...issueFilters }).strict(),
  z.object({ kind: z.literal('control'), ...dateRange, ...issueFilters }).strict(),
  z.object({ kind: z.literal('distribution'), field: dashboardFieldSchema, ...issueFilters }).strict(),
  z.object({ kind: z.literal('matrix'), first: dashboardFieldSchema, second: dashboardFieldSchema, ...issueFilters }).strict(),
  z.object({kind: z.literal('averageAge'), ...calendar}).strict(),
  z.object({kind: z.literal('createdResolved'), ...calendar, cumulative: z.enum(['true', 'false']).default('false'),
    unresolved: z.enum(['true', 'false']).default('false'), versions: reportReleaseMarkerSchema.default('none')}).strict(),
  z.object({kind: z.literal('recentlyCreated'), ...calendar}).strict(),
  z.object({kind: z.literal('resolutionTime'), ...calendar}).strict(),
  z.object({kind: z.literal('timeSince'), ...calendar, dateField: reportDateFieldSchema.default('created')}).strict(),
  z.object({kind: z.literal('groupBy'), field: reportGroupFieldSchema, ...issueFilters}).strict(),
  z.object({kind: z.literal('epicReport'), ...issueFilters, epicId: idSchema, unit: reportUnitSchema.default('issues')}).strict(),
  z.object({kind: z.literal('epicBurndown'), ...issueFilters, epicId: idSchema, unit: reportUnitSchema.optional()}).strict(),
  z.object({kind: z.literal('releaseBurndown'), ...issueFilters, versionId: idSchema, unit: reportUnitSchema.optional()}).strict(),
  z.object({kind: z.literal('versionReport'), ...issueFilters, versionId: idSchema, unit: reportUnitSchema.optional()}).strict(),
  ...worklogQueries,
]).superRefine((input, ctx) => {
  if ('from' in input) {
    const span = (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1;
    const limit = reportRangeLimit('interval' in input ? input.interval : undefined);
    if (span < 1 || span > limit)
      ctx.addIssue({code: 'custom', path: ['to'], message: `Select a range of up to ${limit} days`});
  }
  if (input.kind === 'timeTracking' && input.subtasks !== 'all' && !input.versionId)
    ctx.addIssue({code: 'custom', path: ['versionId'], message: 'Select a version to filter subtasks'});
});
// OpenAPI lists query parameters individually. The runtime discriminator applies the kind-specific requirements.
export const reportQueryParametersSchema = pageSchema.extend({
  kind: z.enum(['burndown', 'velocity', 'flow', 'sprint', 'control', 'distribution', 'matrix',
    'burnup', 'groupBy', 'epicReport', 'epicBurndown', 'releaseBurndown', 'versionReport', ...calendarReportKinds,
    'timeTracking', 'userWorkload', 'versionWorkload']),
  ...issueFilters,
  interval: reportIntervalSchema.optional(),
  dateField: reportDateFieldSchema.optional(),
  cumulative: z.enum(['true', 'false']).optional(),
  unresolved: z.enum(['true', 'false']).optional(),
  versions: reportReleaseMarkerSchema.optional(),
  sprintId: idSchema.optional(),
  unit: reportUnitSchema.optional().describe('Omit to use the board estimation statistic'),
  from: localDate.optional(),
  to: localDate.optional(),
  field: reportGroupFieldSchema.optional(),
  first: dashboardFieldSchema.optional(),
  second: dashboardFieldSchema.optional(),
  versionId: idSchema.optional().describe('Required for releaseBurndown, versionReport and versionWorkload'),
  userId: worklogReportQueries[1].shape.userId.optional().describe('Required for userWorkload'),
  subtasks: optionalWithoutDefault(worklogReportQueries[0].shape.subtasks),
  sort: optionalWithoutDefault(worklogReportQueries[0].shape.sort),
  issues: optionalWithoutDefault(worklogReportQueries[0].shape.issues),
});

export const reportGroupIssueQuerySchema = pageSchema.extend({
  ...issueFilters,
  field: reportGroupFieldSchema,
  value: z.string().max(8192).regex(/^[^\0]*$/).optional(),
}).strict();
export type ReportGroupIssueQuery = z.output<typeof reportGroupIssueQuerySchema>;
export const reportGroupIssueSchema = z.object({id: idSchema, key: z.string(), title: z.string()});
export type ReportGroupIssue = z.infer<typeof reportGroupIssueSchema>;

export type ReportQuery = z.output<typeof reportQuerySchema>;
export type ReportUnit = z.infer<typeof reportUnitSchema>;
export type ReportIssue = { id: string; key: string; title: string; points: number | null; subtask: boolean };
export type BurndownReport = {
  kind: 'burndown'; sprintId: string; unit: ReportUnit; estimation?: BoardEstimation['mode']; timeZone?: string;
  points: { at: string; remaining: number | null; ideal: number | null }[];
};
export type VelocityReport = {
  kind: 'velocity'; estimation?: BoardEstimation['mode'];
  points: { sprintId: string; name: string; committed: number; completed: number }[];
};
export type FlowReport = {
  kind: 'flow';
  columns: { id: string; name: string }[];
  points: { day: string; counts: number[] }[];
};
type SprintReportIssue = ReportIssue & { initialPoints: number | null; added: boolean };
export type SprintReport = {
  kind: 'sprint'; sprintId: string; estimation?: BoardEstimation['mode'];
  done: SprintReportIssue[]; incomplete: SprintReportIssue[];
  totals: { committed: number; completed: number; incomplete: number; removed: number };
  removed: (SprintReportIssue & { outcome: NonNullable<SprintHistory['exitOutcome']> })[];
};
export type ControlReport = {
  kind: 'control'; timeZone?: string;
  points: (Pick<ReportIssue, 'id' | 'key' | 'title'> & { at: string; days: number; average: number; deviation: number })[];
  total: number;
  average: number | null;
  median: number | null;
  deviation: number | null;
  truncated: boolean;
};
export type StatReport = Pick<DashboardWidgetData, 'rows' | 'truncated' | 'axes' | 'fieldNames'> &
  ({ kind: 'distribution'; field: DashboardField } | { kind: 'matrix'; first: DashboardField; second: DashboardField });
export type CalendarReportKind = typeof calendarReportKinds[number];
const calendarReportResponse = z.object({
  kind: z.enum(calendarReportKinds),
  interval: reportIntervalSchema,
  points: z.array(z.object({
    day: localDate, created: taskcupNumber().int(), resolved: taskcupNumber().int(),
    count: taskcupNumber().int(), averageDays: taskcupNumber().nullable(), unresolved: taskcupNumber().int().nullable().optional(),
  })),
  releaseMarkers: z.array(z.object({id: idSchema, name: z.string(), day: localDate})).optional(),
});
export type CalendarReport = z.infer<typeof calendarReportResponse>;

const estimationMode = z.enum(['storyPoints', 'originalEstimate', 'issueCount', 'number']).optional()
  .describe('Estimation statistic. Original time estimates are measured in seconds.');
const burnupReportResponse = z.object({
  kind: z.literal('burnup'), sprintId: idSchema, unit: reportUnitSchema, estimation: estimationMode, timeZone: z.string().optional(),
  points: z.array(z.object({at: z.string().check(dateTimeCheck), scope: taskcupNumber(), completed: taskcupNumber()})),
  guideline: z.array(z.object({at: z.string().check(dateTimeCheck), completed: taskcupNumber()})),
});
export type BurnupReport = z.infer<typeof burnupReportResponse>;

const groupByReportResponse = z.object({
  kind: z.literal('groupBy'), field: reportGroupFieldSchema, truncated: z.boolean(),
  fieldNames: taskcupRecord(z.string(), z.string()), groups: z.array(z.object({
    value: z.string().nullable(), total: taskcupNumber().int(), completed: taskcupNumber().int(),
    issues: z.array(reportGroupIssueSchema),
  })),
});
export type GroupByReport = z.infer<typeof groupByReportResponse>;

export const scopeReportKinds = ['epicReport', 'epicBurndown', 'releaseBurndown', 'versionReport'] as const;
const scopeReportResponse = z.object({
  kind: z.enum(scopeReportKinds), id: idSchema, name: z.string(), unit: reportUnitSchema,
  estimation: estimationMode, timeZone: z.string().optional(),
  totals: z.object({scope: taskcupNumber(), completed: taskcupNumber(), remaining: taskcupNumber(), unestimated: taskcupNumber().int()}),
  forecast: z.object({
    sprints: taskcupNumber().int().nullable(), date: localDate.nullable(),
    optimisticDate: localDate.nullable().optional(), pessimisticDate: localDate.nullable().optional(),
  }),
  plannedStart: localDate.nullable().optional(), plannedEnd: localDate.nullable().optional(),
  points: z.array(z.object({
    at: z.string().check(dateTimeCheck), sprintId: idSchema.nullable(), name: z.string().nullable(),
    scope: taskcupNumber(), completed: taskcupNumber(), remaining: taskcupNumber(), added: taskcupNumber(),
  })),
  issues: z.array(z.object({
    id: idSchema, key: z.string(), title: z.string(), points: taskcupNumber().nullable(), completed: z.boolean(),
  })),
  truncated: z.boolean(),
});
export type ScopeReport = z.infer<typeof scopeReportResponse>;
export type ProjectReport = CalendarReport | BurnupReport | GroupByReport | ScopeReport | BurndownReport | VelocityReport | FlowReport | SprintReport | ControlReport | StatReport | WorklogReport;

const sprintReportIssueSchema = z.object({
  id: idSchema, key: z.string(), title: z.string(), subtask: z.boolean(), added: z.boolean(),
  initialPoints: taskcupNumber().nullable(), points: taskcupNumber().nullable(),
});
export const projectReportResponseSchema = taskcupUnion([
  worklogReportSchema, calendarReportResponse, burnupReportResponse, groupByReportResponse, scopeReportResponse,
  z.object({
    kind: z.literal('burndown'), sprintId: idSchema, unit: reportUnitSchema, estimation: estimationMode,
    timeZone: z.string().optional(),
    points: z.array(z.object({at: z.string(), remaining: taskcupNumber().nullable(), ideal: taskcupNumber().nullable()})),
  }),
  z.object({
    kind: z.literal('velocity'), estimation: estimationMode,
    points: z.array(z.object({sprintId: idSchema, name: z.string(), committed: taskcupNumber(), completed: taskcupNumber()})),
  }),
  z.object({
    kind: z.literal('sprint'), sprintId: idSchema, estimation: estimationMode,
    done: z.array(sprintReportIssueSchema), incomplete: z.array(sprintReportIssueSchema),
    removed: z.array(sprintReportIssueSchema.extend({
      outcome: z.enum(['done_at_completion', 'carried_over', 'removed', 'deleted', 'moved_project']),
    })),
    totals: z.object({committed: taskcupNumber(), completed: taskcupNumber(), incomplete: taskcupNumber(), removed: taskcupNumber()}),
  }),
  z.object({kind: z.enum(['flow', 'control', 'distribution', 'matrix'])}).passthrough(),
]);
