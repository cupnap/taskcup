import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { nameSchema, pageSchema } from '../../common';
import { boardIdSchema } from '../board/schemas';

const date = z.string().date().refine((value) => !value.startsWith('0000'));
const fields = z.object({
  name: nameSchema,
  goal: z.string().trim().max(4000).regex(/^[^\0]*$/),
  startDate: date.nullable(),
  endDate: date.nullable(),
}).strict();
function dateOrder({startDate, endDate}: {startDate?: string | null; endDate?: string | null}) {
  return !startDate || !endDate || startDate <= endDate;
}

export const createSprintSchema = fields.extend({
  goal: fields.shape.goal.default(''),
  startDate: fields.shape.startDate.default(null),
  endDate: fields.shape.endDate.default(null),
}).refine(dateOrder, {path: ['endDate'], message: 'End date must be on or after the start date'});
export const updateSprintSchema = fields.partial()
  .refine((value) => Object.keys(value).length > 0, {message: 'Provide at least one sprint field'})
  .refine(dateOrder, {path: ['endDate'], message: 'End date must be on or after the start date'});
export const startSprintSchema = fields.extend({startDate: date, endDate: date})
  .refine(dateOrder, {path: ['endDate'], message: 'End date must be on or after the start date'});
export const completeSprintSchema = z.object({nextSprintId: boardIdSchema.nullable()}).strict();
const sprintStatusSchema = z.enum(['planned','active','completed']);
export const sprintListSchema = pageSchema.extend({status: sprintStatusSchema.optional()});
export const sprintHistorySchema = pageSchema.extend({issueId: boardIdSchema});

const timestamp = z.string().check(dateTimeCheck);
export const sprintSchema = fields.extend({
  id: boardIdSchema, status: sprintStatusSchema,
  boardId: boardIdSchema.describe('Board used to view or change the sprint'),
  projectId: boardIdSchema.nullable().describe('Visible project associated with the viewing board'),
  startedAt: timestamp.nullable(), completedAt: timestamp.nullable(), createdAt: timestamp,
});
export type SprintStatus = z.infer<typeof sprintStatusSchema>;
export type CreateSprint = z.output<typeof createSprintSchema>;
export type UpdateSprint = z.output<typeof updateSprintSchema>;
export type StartSprint = z.output<typeof startSprintSchema>;
export type Sprint = z.infer<typeof sprintSchema>;
export type SprintExitOutcome = 'done_at_completion' | 'carried_over' | 'removed' | 'deleted' | 'moved_project';
export type SprintHistory = {
  id: string; sprintId: string; issueId: string; enteredAt: string; leftAt: string | null;
  /** Issue type at entry. Subtasks are excluded from sprint commitment and completed points. */
  subtask: boolean;
  startPoints: number | null; endPoints: number | null;
  exitOutcome: SprintExitOutcome | null; doneAtExit: boolean | null;
};
