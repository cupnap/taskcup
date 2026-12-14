import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const startDateSchema = z.string().date().refine((value) => !value.startsWith('0000')).nullable();
export const environmentSchema = z.string().max(20000).regex(/^[^\0\p{Cs}]*$/u);
export const epicNameSchema = z.string().trim().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u).nullable();
export const epicColorSchema = z.string().regex(/^#[a-f\d]{6}$/i).toLowerCase().nullable();
export const epicStatusSchema = z.enum(['todo', 'in_progress', 'done']).nullable();
export const issueCreatorSchema = z.object({id: idSchema, name: z.string()});
export const childProgressSchema = z.object({done: taskcupNumber().int().nonnegative(), total: taskcupNumber().int().positive()});

export const issueExtraFieldsSchema = z.object({
  startDate: startDateSchema.optional(),
  environment: environmentSchema.optional(),
  epicName: epicNameSchema.optional(),
  epicColor: epicColorSchema.optional(),
  epicStatus: epicStatusSchema.optional(),
});

export type IssueExtraFields = z.infer<typeof issueExtraFieldsSchema>;
export type IssueChildProgress = z.infer<typeof childProgressSchema>;

export const issueFlagInputSchema = z.object({
  comment: environmentSchema.refine((value) => value.trim().length > 0).optional(),
}).strict().default({});
export const issueFlagStateSchema = z.object({flagged: z.boolean()});
export const issueVotesSchema = z.object({
  count: taskcupNumber().int().nonnegative(), voted: z.boolean(),
  voters: z.array(issueCreatorSchema), nextCursor: z.string().optional(),
});

export type IssueVotes = z.infer<typeof issueVotesSchema>;

export * from './entity-schemas';
