import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {idSchema} from '../../common';
import {issueKeySchema} from './schemas';

const seededTypes = ['blocks', 'blockedBy', 'relates', 'duplicates', 'duplicatedBy', 'clones', 'clonedBy'] as const;
export const issueLinkTypeSchema = taskcupUnion([
  z.enum(seededTypes),
  taskcupPipeline(idSchema.transform(value => value.toLowerCase())),
]);

export const defaultIssueLinkLabels: Readonly<Record<string, string>> = {
  blocks: 'Блокирует',
  blockedBy: 'Блокируется',
  relates: 'Связана с',
  duplicates: 'Дублирует',
  duplicatedBy: 'Дублируется',
  clones: 'Клонирует',
  clonedBy: 'Клонирована задачей',
};

export const createIssueLinkSchema = z.object({
  targetKey: issueKeySchema,
  type: issueLinkTypeSchema,
}).strict();

export const issueLinkSchema = z.object({
  id: idSchema,
  type: issueLinkTypeSchema,
  label: z.string().optional(),
  issue: z.object({id: idSchema, projectId: idSchema, key: issueKeySchema, title: z.string()}),
}).strict();

export type IssueLinkType = z.infer<typeof issueLinkTypeSchema>;
export type IssueLink = z.infer<typeof issueLinkSchema>;
