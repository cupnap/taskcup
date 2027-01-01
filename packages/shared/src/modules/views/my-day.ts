import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema} from '../../common';
import {taskcupNumber} from '../../validation-number';

const timestamp = z.string().check(dateTimeCheck);
const count = taskcupNumber().int().nonnegative();

export const myDayIssueSchema = z.object({
  id: idSchema, key: z.string(), title: z.string(),
  project: z.object({id: idSchema, name: z.string()}),
  dueDate: z.string().nullable(),
  overdue: z.boolean(),
  picked: z.boolean(),
  // Present only above the project's default priority.
  priority: z.object({name: z.string(), color: z.string().nullable()}).nullable(),
  updatedAt: timestamp,
  lastAction: z.object({kind: z.enum(['comment', 'status', 'change']), at: timestamp}).nullable(),
  idle: z.boolean(),
});
const listSchema = z.object({items: z.array(myDayIssueSchema), total: count});
export const myDayReplySchema = z.object({
  issue: z.object({id: idSchema, key: z.string(), title: z.string(), projectId: idSchema}),
  commentId: idSchema.nullable(),
  author: z.string(),
  mentioned: z.boolean(),
  excerpt: z.string().nullable(),
  createdAt: timestamp,
});
export const myDaySchema = z.object({
  today: listSchema, started: listSchema.extend({idle: count}), next: listSchema,
  projects: z.array(z.object({id: idSchema, key: z.string(), name: z.string(), count})),
  waiting: z.array(myDayReplySchema),
  // Only part of a very long list was read: the totals are lower bounds.
  capped: z.boolean(),
});
export const myDayNextQuerySchema = z.object({
  projectId: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
export const myDayNextSchema = listSchema;
export const myDayPickSchema = z.object({picked: z.boolean()}).strict();

export type MyDayIssue = z.infer<typeof myDayIssueSchema>;
export type MyDayReply = z.infer<typeof myDayReplySchema>;
export type MyDay = z.infer<typeof myDaySchema>;
export type MyDayNext = z.infer<typeof myDayNextSchema>;
