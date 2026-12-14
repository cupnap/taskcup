import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema, pageSchema} from '../../common';

export const viewsActivityKindSchema = z.enum(['created', 'updated', 'commented']);

export const viewsActivityEntrySchema = z.object({
  id: z.string(),
  issueId: idSchema,
  projectId: idSchema,
  key: z.string(),
  title: z.string(),
  person: z.object({id: idSchema, name: z.string()}),
  kind: viewsActivityKindSchema,
  commentId: idSchema.optional(),
  createdAt: z.string().check(dateTimeCheck),
});

const date = z.string().date().refine(value => !value.startsWith('0000'));
const summaryFilters = {
  statusId: idSchema.optional(),
  priorityId: idSchema.optional(),
  typeId: idSchema.optional(),
  assigneeId: taskcupUnion([idSchema, z.literal('unassigned')]).optional(),
  parentId: idSchema.optional(),
  from: date.optional(),
  through: date.optional(),
};
const orderedDays = ({from, through}: {from?: string; through?: string}) => !from || !through || from <= through;
export const viewsSummaryQuerySchema = z.object(summaryFilters).strict().refine(orderedDays, {path: ['through']});
export const viewsActivityQuerySchema = pageSchema.extend({
  ...summaryFilters,
  personId: idSchema.optional(),
  kind: viewsActivityKindSchema.optional(),
}).refine(orderedDays, {path: ['through']});

const count = taskcupNumber().int().nonnegative();
const group = z.object({id: idSchema, name: z.string(), count});
export const viewsSummarySchema = z.object({
  total: count,
  overview: z.object({created: count, updated: count, completed: count, due: count}),
  status: z.array(group.extend({color: z.string()})),
  priority: z.array(group.extend({color: z.string().nullable()})),
  type: z.array(group),
  assignee: z.array(group.extend({id: idSchema.nullable(), name: z.string().nullable()})),
  epics: z.array(group.extend({key: z.string(), done: count})),
});

export type ViewsActivityEntry = z.infer<typeof viewsActivityEntrySchema>;
export type ViewsActivityQuery = z.infer<typeof viewsActivityQuerySchema>;
export type ViewsSummary = z.infer<typeof viewsSummarySchema>;
export type ViewsSummaryQuery = z.infer<typeof viewsSummaryQuerySchema>;
