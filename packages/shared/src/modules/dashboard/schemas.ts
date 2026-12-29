import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import { idSchema, nameSchema } from '../../common';
import {externalLinkSchema} from '../links/schemas';
import { queryExportColumn, queryFilterShareSchema } from '../query/saved';
import { documentLimits, requestLimits, richDocumentSchema, safeHref } from '../document/schemas';

const widgetId = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));

export const dashboardFields = ['status', 'assignee', 'priority', 'type', 'labels'] as const;
export const customStatisticsFieldSchema = taskcupPipeline(z.string()
  .regex(/^cf\[[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\]$/i)
  .transform(value => value.toLowerCase() as `cf[${string}]`));
export const dashboardFieldSchema = taskcupUnion([z.enum(dashboardFields), customStatisticsFieldSchema]);
export const dashboardWidgetSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('filter'), id: widgetId }).strict(),
  z.object({ kind: z.literal('tql'), q: z.string().max(8192).regex(/^[^\0]*$/) }).strict(),
]);
export const dashboardPageSizes = [10, 20, 50] as const;
const pageSize = taskcupUnion([z.literal(10), z.literal(20), z.literal(50)]).optional();
const placement = z.object({
  id: widgetId,
  column: taskcupNumber().int().min(0).max(2),
});
const widget = placement.extend({
  source: dashboardWidgetSourceSchema,
});
const externalPageSource = z.object({kind: z.literal('page'), projectId: widgetId, id: widgetId}).strict();
const independent = placement.extend({ source: z.never().optional() });
const period = {
  days: taskcupNumber().int().min(1).max(365),
  interval: z.enum(['day', 'week', 'month']),
};
const durationUnit = z.enum(['hours', 'days', 'weeks', 'months', 'quarters', 'years']).optional();
const dateField = taskcupUnion([z.enum(['created', 'updated', 'resolved', 'due']), customStatisticsFieldSchema]);
const projectIds = z.array(widgetId).min(1).max(24).refine(ids => new Set(ids).size === ids.length, 'Project identifiers must be unique');
const sprint = { boardId: idSchema, sprintId: idSchema.optional() };
const safeLinkSchema = taskcupPipeline(z.string().trim().max(2048).transform((value, ctx) => {
  const href = safeHref(value);
  if (href && /^(\/|https?:\/\/)/i.test(href) && !/^\/%(?:2f|5c)/i.test(href)) return href;
  ctx.addIssue({ code: 'custom', message: 'Use an HTTP(S) URL or a local path', continue: true });
  return z.NEVER;
}));
export const dashboardWidgetSchema = z.discriminatedUnion('kind', [
  widget.extend({
    kind: z.literal('results'), pageSize,
    fields: z.array(queryExportColumn).min(1).max(queryExportColumn.options.length),
  }).strict(),
  widget.extend({
    kind: z.literal('distribution'), field: dashboardFieldSchema, chart: z.enum(['pie', 'bar']),
  }).strict(),
  widget.extend({
    kind: z.literal('createdResolved'), days: taskcupNumber().int().min(1).max(365), interval: z.enum(['day', 'week']),
  }).strict(),
  widget.extend({ kind: z.literal('matrix'), first: dashboardFieldSchema, second: dashboardFieldSchema }).strict(),
  widget.extend({ kind: z.literal('assigned'), pageSize }).strict(),
  widget.extend({ kind: z.literal('activity'), pageSize }).strict(),
  widget.extend({kind: z.literal('externalPage'), source: externalPageSource}).strict(),
  widget.extend({ kind: z.literal('averageAge'), ...period, unit: durationUnit }).strict(),
  widget.extend({ kind: z.literal('averageTimeInStatus'), ...period, statusId: idSchema }).strict(),
  widget.extend({ kind: z.literal('averageTimesInStatus'), ...period, statusId: idSchema }).strict(),
  widget.extend({ kind: z.literal('bubble'), days: period.days, sizeBy: z.enum(['participants', 'votes']), scale: z.enum(['linear', 'log']).optional() }).strict(),
  independent.extend({ kind: z.literal('daysRemaining'), ...sprint }).strict(),
  independent.extend({ kind: z.literal('favoriteFilters'), pageSize, showIssueCount: z.boolean().optional() }).strict(),
  independent.extend({ kind: z.literal('introduction'), text: z.string().trim().max(4000).regex(/^[^\0]*$/).optional() }).strict(),
  widget.extend({ kind: z.literal('calendar'), includeVersions: z.boolean().optional(), dateField: dateField.optional() }).strict(),
  widget.extend({ kind: z.literal('inProgress'), pageSize }).strict(),
  widget.extend({ kind: z.literal('labels') }).strict(),
  independent.extend({ kind: z.literal('projects'), pageSize, projectIds: projectIds.optional() }).strict(),
  independent.extend({ kind: z.literal('quickLinks'), links: z.array(z.object({ label: nameSchema, href: safeLinkSchema }).strict()).max(20).optional() }).strict(),
  widget.extend({ kind: z.literal('recentlyCreated'), ...period }).strict(),
  widget.extend({ kind: z.literal('resolutionTime'), ...period, unit: durationUnit }).strict(),
  independent.extend({ kind: z.literal('roadMap'), projectId: widgetId.optional(), projectIds: projectIds.optional(), days: period.days }).strict(),
  independent.extend({ kind: z.literal('sprintHealth'), ...sprint }).strict(),
  independent.extend({ kind: z.literal('sprintBurndown'), ...sprint, unit: z.enum(['issues', 'points']).optional() }).strict(),
  widget.extend({
    kind: z.literal('timeSince'), ...period, cumulative: z.boolean().optional(),
    dateField,
  }).strict(),
  widget.extend({ kind: z.literal('timeToFirstResponse'), ...period }).strict(),
  widget.extend({ kind: z.literal('voted'), pageSize }).strict(),
  widget.extend({ kind: z.literal('watched'), pageSize }).strict(),
  independent.extend({ kind: z.literal('spacer'), height: taskcupNumber().int().min(24).max(480).optional() }).strict(),
  widget.extend({ kind: z.literal('heatMap'), field: dashboardFieldSchema }).strict(),
  independent.extend({ kind: z.literal('agileWallboard'), ...sprint }).strict(),
  independent.extend({ kind: z.literal('versionReport'), projectId: idSchema, versionId: idSchema, boardId: idSchema.optional() }).strict(),
  widget.extend({ kind: z.literal('workloadPie'), field: dashboardFieldSchema, measure: z.enum(['original', 'remaining', 'spent']) }).strict(),
  independent.extend({ kind: z.literal('richText'), document: richDocumentSchema }).strict(),
  independent.extend({ kind: z.literal('unavailable') }).strict(),
]);
const columns = taskcupUnion([z.literal(1), z.literal(2), z.literal(3)]);
export const maxDashboardWidgets = 24;
// Each slot can hold a maximum-sized document. The shared JSON envelope
// allowance covers the widget metadata and layout properties.
export const dashboardLayoutBodyBytes = requestLimits.jsonBytes + (maxDashboardWidgets - 1) * documentLimits.maxBytes;
const widgets = z.array(dashboardWidgetSchema).max(maxDashboardWidgets).superRefine((items, ctx) => {
  if (new Set(items.map(item => item.id)).size !== items.length)
    ctx.addIssue({ code: 'custom', message: 'Widget identifiers must be unique' });
  for (const [index, item] of items.entries()) {
    if (item.kind === 'roadMap' && !!item.projectId === !!item.projectIds)
      ctx.addIssue({ code: 'custom', path: [index, 'projectIds'], message: 'Select projects for the road map' });
    if (item.kind === 'results' && new Set(item.fields).size !== item.fields.length)
      ctx.addIssue({ code: 'custom', path: [index, 'fields'], message: 'Table fields must be unique' });
  }
});
const input = z.object({ name: nameSchema, share: queryFilterShareSchema, columns, widgets }).strict();
export const dashboardCreateSchema = input.extend({
  share: queryFilterShareSchema.optional(),
  columns: columns.default(1),
  widgets: widgets.default([]),
});
export const dashboardUpdateSchema = input.partial().extend({ version: taskcupNumber().int().positive() })
  .refine(({ name, share, columns, widgets }) => name !== undefined || share !== undefined || columns !== undefined || widgets !== undefined);
export const dashboardDefaultSchema = z.object({ id: idSchema.nullable() }).strict();
export const dashboardFavoriteSchema = z.object({ favorite: z.boolean() }).strict();
export const dashboardCopySchema = z.object({ name: nameSchema, share: queryFilterShareSchema.optional() }).strict();
export const dashboardSystemUpdateSchema = input.omit({share: true}).partial().extend({
  version: taskcupNumber().int().positive(),
  share: taskcupUnion([z.object({kind: z.literal('all')}).strict(), z.object({kind: z.literal('public')}).strict()]).optional(),
}).refine(({ name, share, columns, widgets }) => name !== undefined || share !== undefined || columns !== undefined || widgets !== undefined);
export const systemDashboardId = 'd54833de-11c5-4016-a02e-ff7424ebd266';
export const dashboardSchema = input.extend({
  id: idSchema, ownerId: idSchema.nullable(), version: taskcupNumber().int().positive(), favorite: z.boolean(), system: z.boolean(),
});
export const dashboardWidgetDataSchema = z.object({
  id: idSchema,
  rows: z.array(taskcupRecord(z.string(), taskcupUnion([z.string(), taskcupNumber(), z.null(), z.array(z.string())]))),
  truncated: z.boolean().optional(),
  projectIds: z.array(idSchema),
  total: taskcupNumber().optional(),
  searchQuery: z.string().optional(),
  axes: z.object({first: z.array(z.string().nullable()), second: z.array(z.string().nullable())}).optional(),
  fieldNames: taskcupRecord(z.string(), z.string()).optional(),
  page: externalLinkSchema.optional(),
  error: z.object({status: taskcupNumber().int(), code: z.string(), message: z.string()}).optional(),
});
export const dashboardFavoriteCountSchema = z.object({
  count: taskcupUnion([taskcupNumber().int().min(0).max(1000), z.literal('1000+')]),
  projectIds: z.array(idSchema),
});
export type DashboardFavoriteCount = z.infer<typeof dashboardFavoriteCountSchema>;

export const dashboardDataSchema = z.object({widgets: z.array(dashboardWidgetDataSchema), projectIds: z.array(idSchema)});

export type DashboardField = z.infer<typeof dashboardFieldSchema>;
export function statisticsFieldId(field: string) {
  return field.startsWith('cf[') ? field.slice(3, -1) : undefined;
}
export type DashboardWidgetSource = z.infer<typeof dashboardWidgetSourceSchema>;
export type DashboardWidget = z.infer<typeof dashboardWidgetSchema>;
export type DashboardCreateRequest = z.output<typeof dashboardCreateSchema>;
export type DashboardCreate = DashboardCreateRequest & Pick<z.output<typeof input>, 'share'>;
export type DashboardUpdate = z.output<typeof dashboardUpdateSchema>;
export type Dashboard = z.infer<typeof dashboardSchema>;
export type DashboardWidgetData = z.infer<typeof dashboardWidgetDataSchema>;
export type DashboardData = z.infer<typeof dashboardDataSchema>;
export const dashboardRefreshSeconds = 5;
export const dashboardParallelGadgets = 3;
