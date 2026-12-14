import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {richDocumentSchema} from '../document/schemas';
import {z} from 'zod';
import {offsetDateTimeCheck, optionalWithoutDefault} from '../../validation';
import {externalAuthorSchema,idSchema, pageResultSchema, pageSchema} from '../../common';
import {directoryRoleIdSchema} from '../permission-directory/schemas';

export const worklogUnitSchema = z.enum(['minute', 'hour', 'day', 'week']);
export const worklogSettingsSchema = z.object({
  enabled: z.boolean(),
  hoursPerDay: taskcupNumber().min(0.01).max(24),
  daysPerWeek: taskcupNumber().min(0.01).max(7),
  format: z.enum(['pretty', 'days', 'hours']),
  defaultUnit: worklogUnitSchema,
}).strict();
export type WorklogSettings = z.infer<typeof worklogSettingsSchema>;

export const worklogMaxSeconds = 2_147_483_647;
const seconds = taskcupNumber().int().min(0).max(worklogMaxSeconds);
const durationText = z.string().trim().min(1).max(120).regex(/^[\d.\swdhm]+$/i);
export const worklogDurationSchema = taskcupUnion([seconds, durationText]);
export const worklogEstimateSchema = worklogDurationSchema.nullable();
export type WorklogDuration = z.infer<typeof worklogDurationSchema>;

export const worklogVisibilitySchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('role'), id: directoryRoleIdSchema}).strict(),
  z.object({kind: z.literal('group'), id: idSchema}).strict(),
]);
export type WorklogVisibility = z.infer<typeof worklogVisibilitySchema>;

const automatic = z.object({mode: z.literal('auto')}).strict();
const leave = z.object({mode: z.literal('leave')}).strict();
const set = z.object({mode: z.literal('set'), seconds: worklogDurationSchema}).strict();
const manual = z.object({mode: z.literal('manual'), seconds: worklogDurationSchema}).strict();
const adjustment = z.discriminatedUnion('mode', [automatic, leave, set, manual]);
const editAdjustment = z.discriminatedUnion('mode', [automatic, leave, set]);
export type WorklogAdjustment = z.infer<typeof adjustment>;

const startedAt = z.string().check(offsetDateTimeCheck).refine(value => {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;
});
const comment = z.string().max(20000).regex(/^[^\0]*$/);
const entry = z.object({
  seconds: worklogDurationSchema,
  startedAt,
  comment: comment.default(''),
  visibility: worklogVisibilitySchema.nullable().default(null),
}).strict();
export const createWorklogSchema = entry.extend({adjustment: adjustment.optional()});
export const updateWorklogSchema = entry.partial().extend({
  comment: optionalWithoutDefault(entry.shape.comment),
  visibility: optionalWithoutDefault(entry.shape.visibility),
  adjustment: editAdjustment.optional(),
})
  .refine(value => Object.values(value).some(field => field !== undefined), 'Supply at least one change');
export const deleteWorklogSchema = z.object({adjustment: adjustment.optional()}).strict().optional();
export type CreateWorklog = z.infer<typeof createWorklogSchema>;
export type UpdateWorklog = z.infer<typeof updateWorklogSchema>;

export const worklogSchema = z.object({
  id: idSchema, issueId: idSchema, seconds: seconds.positive(), startedAt, comment,
  author: z.object({id: idSchema, name: z.string()}),
  editor:z.object({id:idSchema,name:z.string()}).optional(), commentDocument:richDocumentSchema.optional(),
  externalAuthor:externalAuthorSchema.optional(),
  visibility: worklogVisibilitySchema.nullable(),
  createdAt: startedAt, updatedAt: startedAt,
  canEdit: z.boolean(), canDelete: z.boolean(),
});
export type Worklog = z.infer<typeof worklogSchema>;

export const worklogVisibilityChoiceSchema = z.object({target: worklogVisibilitySchema, name: z.string()});

export const worklogFieldsSchema = z.object({
  originalEstimate: seconds.nullable().optional(),
  remainingEstimate: seconds.nullable().optional(),
  timeSpent: taskcupNumber().nonnegative().optional(),
  workRatio: taskcupNumber().nonnegative().optional(),
  aggregateOriginalEstimate: taskcupNumber().nonnegative().optional(),
  aggregateRemainingEstimate: taskcupNumber().nonnegative().optional(),
  aggregateTimeSpent: taskcupNumber().nonnegative().optional(),
});
export type WorklogFields = z.infer<typeof worklogFieldsSchema>;

const unitLetter = {minute: 'm', hour: 'h', day: 'd', week: 'w'} as const;
function factors(settings: Pick<WorklogSettings, 'hoursPerDay' | 'daysPerWeek'>) {
  const day = settings.hoursPerDay * 3600;
  return {w: day * settings.daysPerWeek, d: day, h: 3600, m: 60};
}

export function worklogDurationPrefix(text: string) {
  return /^(?:\d{1,10}(?:\.\d{1,6})?\s*[wdhm](?=\s|\d|$)\s*)+/i.exec(text)?.[0].trimEnd();
}

export function worklogDurationParts(input: string) {
  const value = input.trim().toLowerCase();
  if (/^\d{1,10}(?:\.\d{1,6})?$/.test(value)) return {w: 0, d: 0, h: 0, m: 0, fallback: Number(value)};
  if (worklogDurationPrefix(value) !== value) return null;
  const parts = {w: 0, d: 0, h: 0, m: 0, fallback: 0};
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)\s*([wdhm])/g))
    parts[unit as 'w' | 'd' | 'h' | 'm'] += Number(amount);
  return parts;
}

export function worklogSeconds(input: WorklogDuration, settings: WorklogSettings): number | null {
  if (typeof input === 'number') return input;
  const parts = worklogDurationParts(input);
  if (!parts) return null;
  const units = factors(settings);
  return bounded(parts.w * units.w + parts.d * units.d + parts.h * units.h +
    parts.m * units.m + parts.fallback * units[unitLetter[settings.defaultUnit]]);
}

function bounded(seconds: number) {
  const rounded = Math.round(seconds);
  return rounded <= worklogMaxSeconds ? rounded : null;
}

export function formatWorklogDuration(seconds: number, settings: WorklogSettings, locale: string) {
  const sizes = factors(settings);
  const unit = (value: number, name: string) => new Intl.NumberFormat(locale, {
    style: 'unit', unit: name, unitDisplay: 'narrow', maximumFractionDigits: 3,
  }).format(value);
  if (settings.format === 'hours') return unit(seconds / sizes.h, 'hour');
  if (settings.format === 'days') return unit(seconds / sizes.d, 'day');
  const parts: string[] = [];
  let left = seconds;
  for (const [name, size] of [
    ['week', sizes.w], ['day', sizes.d], ['hour', sizes.h], ['minute', sizes.m], ['second', 1],
  ] as const) {
    const count = Math.floor(left / size);
    if (count > 0) {
      parts.push(unit(count, name));
      left -= count * size;
    }
  }
  return parts.join(' ') || unit(0, 'minute');
}

const worklogCalendarDate = z.string().date().refine(date => date >= '0001-01-01');
const canonicalId = taskcupPipeline(idSchema.transform(id => id.toLowerCase()));
const totalSeconds = taskcupNumber().nonnegative();
const issueIdentity = z.object({id: idSchema, key: z.string(), title: z.string()});

export const worklogTimesheetQuerySchema = pageSchema.extend({
  week: worklogCalendarDate.optional(),
  projectId: canonicalId.optional(),
});
const timesheetRow = issueIdentity.extend({projectId: idSchema, seconds: z.array(totalSeconds).length(7), totalSeconds});
export const worklogTimesheetSchema = pageResultSchema(timesheetRow).extend({
  week: worklogCalendarDate, zone: z.string(), days: z.array(worklogCalendarDate).length(7),
  dayTotals: z.array(totalSeconds).length(7), totalSeconds,
});
export type WorklogTimesheet = z.infer<typeof worklogTimesheetSchema>;

const worklogReportSubtasks = z.enum(['all', 'sameVersion', 'sameOrUnversioned']).default('all');
export type WorklogReportSubtasks = z.output<typeof worklogReportSubtasks>;
export const worklogReportQueries = [
  pageSchema.extend({
    kind: z.literal('timeTracking'), versionId: canonicalId.optional(), subtasks: worklogReportSubtasks,
    sort: z.enum(['number', 'leastComplete', 'mostComplete']).default('number'),
    issues: z.enum(['all', 'incomplete']).default('all'),
  }),
  pageSchema.extend({kind: z.literal('userWorkload'), userId: canonicalId}),
  pageSchema.extend({kind: z.literal('versionWorkload'), versionId: canonicalId, subtasks: worklogReportSubtasks}),
] as const;

const resultStats = z.object({remainingEstimate: totalSeconds, count: taskcupNumber().int().nonnegative()});
const timeTrackingRow = issueIdentity.extend({
  done: z.boolean(), originalEstimate: totalSeconds.nullable(), remainingEstimate: totalSeconds.nullable(),
  timeSpent: totalSeconds, accuracy: taskcupNumber().nullable(), aggregateOriginalEstimate: totalSeconds.nullable(),
  aggregateRemainingEstimate: totalSeconds.nullable(), aggregateTimeSpent: totalSeconds, aggregateAccuracy: taskcupNumber().nullable(),
});
const timeTrackingReport = pageResultSchema(timeTrackingRow).extend({
  kind: z.literal('timeTracking'), versionId: idSchema.nullable(),
  totals: resultStats.extend({originalEstimate: totalSeconds, timeSpent: totalSeconds, accuracy: taskcupNumber(), done: taskcupNumber().int().nonnegative()}),
});
const workloadProject = resultStats.extend({id: idSchema, key: z.string(), name: z.string()});
const worklogUserWorkload = pageResultSchema(workloadProject).extend({
  kind: z.literal('userWorkload'), userId: idSchema, totals: resultStats,
});
const assignee = z.object({id: idSchema, name: z.string()}).nullable();
const workloadIssue = issueIdentity.extend({assignee, remainingEstimate: totalSeconds.nullable()});
const worklogVersionWorkload = pageResultSchema(workloadIssue).extend({
  kind: z.literal('versionWorkload'), versionId: idSchema, totals: resultStats,
  assignees: z.array(resultStats.extend({assignee})).max(100),
});
export const worklogReportSchema = z.discriminatedUnion('kind', [timeTrackingReport, worklogUserWorkload, worklogVersionWorkload]);
export type TimeTrackingReport = z.infer<typeof timeTrackingReport>;
export type UserWorkloadReport = z.infer<typeof worklogUserWorkload>;
export type VersionWorkloadReport = z.infer<typeof worklogVersionWorkload>;
export type WorklogReport = z.infer<typeof worklogReportSchema>;
