import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, nameSchema} from '../../common';
import {timeZoneSchema} from '../identity/schemas';

const query = z.string().trim().min(1).max(8192).regex(/^[^\0]*$/);
export const boardColorSchema = z.string().regex(/^#[a-fA-F0-9]{6}$/);
const distinct = <T>(items: T[]) => new Set(items).size === items.length;
export const boardDetailTabs = ['description', 'attachments', 'activity'] as const;
export const boardFieldIds = ['title', 'status', 'type', 'priority', 'assignee', 'reporter', 'labels', 'storyPoints',
  'originalEstimate', 'remainingEstimate', 'dueDate', 'createdAt', 'updatedAt', 'resolution', 'components', 'fixVersions'] as const;
const fieldId = taskcupUnion([z.enum(boardFieldIds), taskcupPipeline(idSchema.transform(id => id.toLowerCase()))]);
export const boardCalendarSchema = z.object({
  timeZone: timeZoneSchema,
  weekdays: z.array(taskcupNumber().int().min(1).max(7)).min(1).max(7).refine(distinct),
  holidays: z.array(z.string().date().refine(date => date >= '0001-01-01')).max(366).refine(distinct),
}).strict();
export const boardEstimationSchema = z.discriminatedUnion('mode', [
  z.object({mode: z.literal('storyPoints')}).strict(),
  z.object({mode: z.literal('originalEstimate')}).strict(),
  z.object({mode: z.literal('issueCount')}).strict(),
  z.object({mode: z.literal('number'), fieldId: taskcupPipeline(idSchema.transform(id => id.toLowerCase()))}).strict(),
]);

const rules = z.discriminatedUnion('mode', [
  z.object({mode: z.literal('none')}).strict(),
  z.object({mode: z.enum(['type', 'priority', 'assignee']),
    values: z.array(z.object({id: taskcupUnion([idSchema, z.literal('unassigned')]), color: boardColorSchema}).strict())
      .max(100).refine(values => distinct(values.map(({id}) => id))),
  }).strict(),
  z.object({mode: z.literal('query'), rules: z.array(z.object({q: query, color: boardColorSchema}).strict()).max(10)}).strict(),
]);
export const boardPresentationSchema = z.object({
  lanes: z.array(z.object({name: nameSchema, q: query}).strict()).max(10)
    .refine(items => distinct(items.map(({name}) => name.toLowerCase()))).optional(),
  colors: rules.optional(),
  cardLayout: z.object({
    board: z.array(fieldId).max(3).refine(distinct),
    backlog: z.array(fieldId).max(3).refine(distinct),
  }).strict().optional(),
  calendar: boardCalendarSchema.nullable().optional(),
  estimation: boardEstimationSchema.optional(),
  kanbanSubFilter: query.nullable().optional(),
  hideReleased: z.boolean().nullable().optional(),
  detail: z.object({
    fields: z.array(fieldId).max(20).refine(distinct),
    tabs: z.array(z.enum(boardDetailTabs)).max(boardDetailTabs.length).refine(distinct),
  }).strict().nullable().optional(),
}).strict();

export const boardLaneIdSchema = z.string().regex(/^(all|other|query:[0-9]|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/);
export const boardLaneSchema = z.object({id: boardLaneIdSchema, name: z.string().nullable()});
export const boardCoverUpdateSchema = z.object({attachmentId: idSchema.nullable()}).strict();
export type BoardPresentation = z.infer<typeof boardPresentationSchema>;
export type BoardCalendar = z.infer<typeof boardCalendarSchema>;
export type BoardEstimation = z.infer<typeof boardEstimationSchema>;
export type BoardLane = z.infer<typeof boardLaneSchema>;
export type BoardFieldId = z.infer<typeof fieldId>;
export const boardCardFieldSchema = z.object({
  id: fieldId, name: z.string().optional(), format: z.enum(['day', 'time']).optional(),
  value: taskcupUnion([z.string(), taskcupNumber(), z.boolean(), z.array(z.string()), z.null()]),
});
export const boardCoverSchema = z.object({attachmentId: idSchema, name: z.string()});
export const boardIssueDetailSchema = z.object({
  fields: z.array(boardCardFieldSchema), tabs: z.array(z.enum(boardDetailTabs)), cover: boardCoverSchema.optional(),
});
export type BoardCardField = z.infer<typeof boardCardFieldSchema>;
export type BoardCover = z.infer<typeof boardCoverSchema>;
export type BoardIssueDetail = z.infer<typeof boardIssueDetailSchema>;
