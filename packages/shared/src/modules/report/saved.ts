import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema, nameSchema} from '../../common';
import {dashboardFieldSchema, dashboardWidgetSourceSchema} from '../dashboard/schemas';

export const savedReportOperationSchema = z.enum(['created','updated','deleted']);
export const savedReportKinds = ['distribution','timeline','matrix','count','results','activity'] as const;
export const savedReportDistributionCharts = ['bar','column','pie','donut'] as const;
export const savedReportTimelineCharts = ['line','area','bars'] as const;

const scalarText = (value: string) => !/[\uD800-\uDFFF]/u.test(value);
const reportName = nameSchema.refine(scalarText,'Invalid Unicode in name');
const layoutItem = z.object({
  id:taskcupPipeline(idSchema.transform(id => id.toLowerCase())),
  name:reportName,
  width:z.enum(['half','full']),
});

const pageSize = taskcupUnion([z.literal(10),z.literal(20),z.literal(50)]);
const distribution = layoutItem.extend({
  kind:z.literal('distribution'), field:dashboardFieldSchema, chart:z.enum(savedReportDistributionCharts),
});
const timeline = layoutItem.extend({
  kind:z.literal('timeline'), chart:z.enum(savedReportTimelineCharts),
  days:taskcupNumber().int().min(1).max(365), interval:z.enum(['day','week']),
});
const matrix = layoutItem.extend({kind:z.literal('matrix'), first:dashboardFieldSchema, second:dashboardFieldSchema});
const count = layoutItem.extend({kind:z.literal('count')});
const results = layoutItem.extend({kind:z.literal('results'), pageSize});
const activity = layoutItem.extend({kind:z.literal('activity'), pageSize});
const variants = [distribution,timeline,matrix,count,results,activity] as const;
const source = {source:dashboardWidgetSourceSchema};
const widgetSchema = z.discriminatedUnion('kind', [
  distribution.extend(source).strict(), timeline.extend(source).strict(),
  matrix.extend(source).strict(), count.extend(source).strict(), results.extend(source).strict(), activity.extend(source).strict(),
]);
const widgetViewSchema = z.discriminatedUnion('kind',variants);
const layoutSchema = z.object({
  widgets:z.array(widgetSchema).max(12).superRefine((items,context) => {
    if (new Set(items.map(item => item.id)).size !== items.length)
      context.addIssue({code:'custom',message:'Widget identifiers must be unique'});
    for (const [index,item] of items.entries())
      if (item.source.kind === 'tql' && !scalarText(item.source.q))
        context.addIssue({code:'custom',path:[index,'source','q'],message:'Invalid Unicode in query'});
  }),
}).strict();
export const savedReportCreateSchema = z.object({name:reportName, layout:layoutSchema}).strict();
export const savedReportDeleteSchema = z.object({revision:taskcupNumber().int().positive()}).strict();
export const savedReportUpdateSchema = savedReportCreateSchema.extend(savedReportDeleteSchema.shape).strict();
export const savedReportSummarySchema = z.object({id:idSchema,name:reportName,revision:taskcupNumber().int().positive()});
export const savedReportSchema = savedReportSummarySchema.extend({
  ownerId:idSchema.describe('Account that created this project report'),
  layout:layoutSchema,
});
const row = taskcupRecord(z.string(), taskcupUnion([z.string(),taskcupNumber(),z.array(z.string()),z.null()]));
const widgetData = z.object({
  id:idSchema,
  rows:z.array(row),
  total:taskcupNumber().int().optional(),
  truncated:z.boolean().optional(),
  axes:z.object({first:z.array(z.string().nullable()),second:z.array(z.string().nullable())}).optional(),
  fieldNames:taskcupRecord(z.string(), z.string()).optional(),
  error:z.enum(['NOT_FOUND','INVALID_INPUT']).optional(),
});
export const savedReportDataSchema = savedReportSummarySchema.extend({
  widgets:z.array(widgetViewSchema.and(z.object({data:widgetData}))),
});

export type SavedReportKind = typeof savedReportKinds[number];
export type SavedReportWidget = z.infer<typeof widgetSchema>;
export type SavedReportWidgetView = z.infer<typeof widgetViewSchema>;
export type SavedReportWidgetData = z.infer<typeof widgetData>;
export type SavedReportInput = z.infer<typeof savedReportCreateSchema>;
export type SavedReportUpdate = z.infer<typeof savedReportUpdateSchema>;
export type SavedReportSummary = z.infer<typeof savedReportSummarySchema>;
export type SavedReport = z.infer<typeof savedReportSchema>;
export type SavedReportData = z.infer<typeof savedReportDataSchema>;
