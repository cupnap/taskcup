import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {idSchema, pageSchema} from '../../common';
import {issueKeySchema, issueSearchTextSchema} from '../issue/schemas';
import {startDateSchema} from '../issue-extras/schemas';

export const scheduleFiltersSchema = pageSchema.extend({
  q: issueSearchTextSchema.optional(),
  statusId: idSchema.optional(),
  priorityId: idSchema.optional(),
  assigneeId: taskcupUnion([idSchema, z.literal('unassigned')]).optional(),
});

const calendarDay = startDateSchema.unwrap();
const dayMs = 86_400_000;
export const calendarQuerySchema = scheduleFiltersSchema.extend({
  from: calendarDay,
  to: calendarDay,
}).superRefine(({from, to}, ctx) => {
  const span = Date.parse(to) - Date.parse(from);
  if (span < 0 || span >= 366 * dayMs)
    ctx.addIssue({code: 'custom', path: ['to'], message: 'Choose a date range of up to 366 days'});
});

export const scheduleEntrySchema = z.object({
  id: idSchema,
  key: issueKeySchema,
  title: z.string(),
  startDate: startDateSchema,
  dueDate: startDateSchema,
  status: z.string(),
  category: z.enum(['todo', 'in_progress', 'done']),
});

export type ScheduleEntry = z.infer<typeof scheduleEntrySchema>;

const scheduleDatesSchema = z.object({startDate: startDateSchema, dueDate: startDateSchema}).strict();
export const calendarDateChangeSchema = scheduleDatesSchema.partial().extend({
  expected: scheduleDatesSchema.describe('Dates shown before the move. Changed dates return 409 ISSUE_EDIT_STALE; edits of other fields do not.'),
}).superRefine(({expected, startDate, dueDate}, ctx) => {
  const start = startDate === undefined ? expected.startDate : startDate;
  const due = dueDate === undefined ? expected.dueDate : dueDate;
  if (startDate === undefined && dueDate === undefined)
    ctx.addIssue({code: 'custom', path: ['dueDate'], message: 'Provide a start or due date'});
  if (start && due && start > due)
    ctx.addIssue({code: 'custom', path: ['dueDate'], message: 'The due date must be on or after the start date'});
});
export type ScheduleDatePatch = Omit<z.infer<typeof calendarDateChangeSchema>, 'expected'>;
