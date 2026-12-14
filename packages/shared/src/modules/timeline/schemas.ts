import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, pageResultSchema, pageSchema} from '../../common';
import {issueKeySchema, issueVersionSchema} from '../issue/schemas';

const date = z.string().date().refine(value => !value.startsWith('0000'));
const optionalDate = date.optional();
export const timelineQuerySchema = pageSchema.extend({
  from: optionalDate.describe('First day of the sprint and release marker window'),
  to: optionalDate.describe('Last day of the sprint and release marker window'),
  statusId: idSchema.optional(),
  epicId: idSchema.optional(),
  assigneeId: taskcupUnion([idSchema, z.literal('unassigned')]).optional(),
  label: z.string().trim().min(1).max(64).regex(/^[^\0\p{Cs}]*$/u).optional(),
  completed: z.enum(['true', 'false']).optional(),
  level: taskcupPipeline(z.string().regex(/^([1-9]|[12][0-9]|3[01])$/).transform(Number)).optional(),
  scheduleBySprint: z.enum(['true','false']).optional(),
}).refine(({from, to}) => !from || !to || from <= to, {path: ['to'], message: 'End date precedes start date'});

export const timelineChildSchedulingSchema = z.enum(['off','dates','sprints']);
export const timelineSettingsSchema = z.object({
  childScheduling: timelineChildSchedulingSchema,
  version: taskcupNumber().int().min(0).max(2147483647),
}).strict();
export type TimelineSettings = z.infer<typeof timelineSettingsSchema>;

const statusCategory = z.enum(['todo', 'in_progress', 'done']);
const sprintDates = z.object({startDate: date, endDate: date}).strict();
export const timelineRowSchema = z.object({
  id: idSchema, key: issueKeySchema, number: taskcupNumber().int(), title: z.string(),
  parentId: idSchema.nullable(), epic: z.boolean(), color: z.string().nullable(),
  hierarchyLevel: taskcupNumber().int().nonnegative(), canEditDates: z.boolean(), version: issueVersionSchema,
  status: statusCategory,
  startDate: date.nullable(), dueDate: date.nullable(),
  rolledUpStart: date.nullable(), rolledUpEnd: date.nullable(),
  sprintId: idSchema.nullable(),
  sprintDates: sprintDates.nullable(),
  progress: z.object({done: taskcupNumber().int().nonnegative(), total: taskcupNumber().int().nonnegative()}).strict(),
}).strict();
const dependency = z.object({
  id: idSchema, sourceId: idSchema, targetId: idSchema,
  sourceKey: issueKeySchema, targetKey: issueKeySchema, conflict: z.boolean(),
}).strict();
const sprint = sprintDates.extend({
  id: idSchema, name: z.string(),
  status: z.enum(['planned', 'active', 'completed']),
}).strict();
const release = z.object({id: idSchema, name: z.string(), releaseDate: date, released: z.boolean()}).strict();
export const timelineSnapshotSchema = pageResultSchema(timelineRowSchema).extend({
  dependencies: z.array(dependency), sprints: z.array(sprint), releases: z.array(release),
  childScheduling: timelineChildSchedulingSchema,
  sprintScope: z.string().regex(/^[a-f0-9]{64}$/),
});
export type TimelineQuery = z.output<typeof timelineQuerySchema>;
export type TimelineRow = z.infer<typeof timelineRowSchema>;
export type TimelineSnapshot = z.infer<typeof timelineSnapshotSchema>;
