import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema, nameSchema, pageResultSchema, pageSchema} from '../../common';
import {queryExportSchema, querySavedFilterSchema} from '../query/saved';

export const linksFeedKindSchema = z.enum(['calendar', 'spreadsheet']);
const common = z.object({name: nameSchema.regex(/^[^\p{Cc}]+$/u)});
const pastDays = taskcupNumber().int().min(0).max(3650);
const futureDays = taskcupNumber().int().min(0).max(3650);
const calendar = common.extend({
  kind: z.literal('calendar'), projectId: idSchema,
  pastDays: pastDays.default(90), futureDays: futureDays.default(365),
}).strict();
const spreadsheet = common.extend({
  kind: z.literal('spreadsheet'),
  q: queryExportSchema.shape.q.removeDefault().optional(),
  filterId: idSchema.optional(), columns: querySavedFilterSchema.shape.columns.optional(),
}).strict();

export const linksFeedCreateSchema = z.discriminatedUnion('kind', [calendar, spreadsheet])
  .refine(feed => feed.kind !== 'spreadsheet' || feed.filterId === undefined || feed.q === undefined, {
    path: ['q'], message: 'Choose either a TQL query or a saved filter',
  });
export const linksFeedListSchema = pageSchema.extend({
  kind: linksFeedKindSchema.optional(), projectId: idSchema.optional(),
}).refine(page => !page.projectId || page.kind === 'calendar', {path: ['projectId']});
const metadata = z.object({id: idSchema, createdAt: z.string().check(dateTimeCheck)});
export const linksFeedSchema = z.discriminatedUnion('kind', [calendar.merge(metadata), spreadsheet.merge(metadata)]);
export const linksFeedPageSchema = pageResultSchema(linksFeedSchema);
export const linksFeedCreatedSchema = z.object({
  feed: linksFeedSchema,
  path: z.string().regex(/^\/api\/links\/(?:calendar\.ics|spreadsheet\.csv)\?key=[A-Za-z0-9_-]{43}$/)
    .describe('Private URL path shown once. Resolve it against your Taskcup origin.'),
}).strict();
export const linksFeedKeyQuerySchema = z.object({
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/).describe('Secret issued by POST /links/feeds'),
}).strict();

export type LinksFeed = z.infer<typeof linksFeedSchema>;
export type LinksFeedCreate = z.infer<typeof linksFeedCreateSchema>;
export type LinksFeedCreated = z.infer<typeof linksFeedCreatedSchema>;
export type LinksFeedList = z.infer<typeof linksFeedListSchema>;
export type LinksCalendarFeed = Extract<LinksFeedCreate, {kind: 'calendar'}>;
export type LinksSpreadsheetFeed = Extract<LinksFeedCreate, {kind: 'spreadsheet'}>;
