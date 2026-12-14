import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck} from '../../validation';
import {idSchema, searchPageSchema} from '../../common';
import {createIssueSchema, issueDescriptionSchema, issueKeySchema} from '../issue/schemas';

export const issueOpsStatePageSchema = searchPageSchema;
export const issueOpsStateItemSchema = z.object({
  id: idSchema, key: issueKeySchema, title: z.string(), projectId: idSchema, since: z.string().check(dateTimeCheck),
});
export const issueOpsTemplateInputSchema = z.object({description: issueDescriptionSchema}).strict();
export const issueOpsTemplateSchema = issueOpsTemplateInputSchema.extend({typeId: idSchema});

export const issueOpsBulkArchiveSchema = taskcupUnion([
  z.object({keys:taskcupPipeline(z.array(issueKeySchema).min(1).max(1000).transform(keys => [...new Set(keys)]))}).strict(),
  z.object({tql:z.string().trim().max(16000).regex(/^[^\0]*$/)}).strict(),
]);
export const issueOpsArchiveJobSchema = z.object({
  id:idSchema,
  state:z.enum(['queued','running','completed','failed','cancelled']),
  total:taskcupNumber().int().nonnegative(),
  processed:taskcupNumber().int().nonnegative(),
  archived:taskcupNumber().int().nonnegative(),
  skipped:taskcupNumber().int().nonnegative(),
  errorCode:z.string().nullable(),
});
export const issueOpsBulkCreateSchema = createIssueSchema.pick({typeId:true,parentId:true}).extend({
  titles:z.array(createIssueSchema.shape.title).min(1).max(50),
});
export type IssueOpsBulkArchive = z.infer<typeof issueOpsBulkArchiveSchema>;
export type IssueOpsArchiveJob = z.infer<typeof issueOpsArchiveJobSchema>;

const issueOption = z.object({id:idSchema, name:z.string(), position:taskcupNumber().int(), isDefault:z.boolean()});
const issuePerson = z.object({id:idSchema, name:z.string(), active:z.boolean().optional()});
const catalogueOption = issueOption.extend({icon:z.string().nullable().optional(),description:z.string().optional()});
export const issueOpsIssueResponseSchema = z.object({
  id:idSchema, key:issueKeySchema, projectId:idSchema, number:taskcupNumber().int().positive(),
  title:z.string(), description:issueDescriptionSchema, descriptionVersion:taskcupNumber().int().positive(),
  typeId:idSchema, statusId:idSchema, priorityId:idSchema, authorId:idSchema, assigneeId:idSchema.nullable(),
  parentId:idSchema.nullable(), labels:z.array(z.string()), dueDate:z.string().date().nullable(),
  type:catalogueOption.extend({subtask:z.boolean(),epic:z.boolean(),catalogueId:idSchema.optional()}),
  status:issueOption.extend({category:z.enum(['todo','in_progress','done']),color:z.string().optional()}),
  priority:catalogueOption.extend({color:z.string().nullable().optional()}),
  author:issuePerson, assignee:issuePerson.nullable(), mentions:z.array(issuePerson).optional(),
  createdAt:z.string().check(dateTimeCheck), updatedAt:z.string().check(dateTimeCheck), resolvedAt:z.string().check(dateTimeCheck).nullable(),
  archived:z.boolean().optional(), archivedAt:z.string().check(dateTimeCheck).optional(),
  resolution:z.object({id:idSchema,name:z.string(),legacyKey:z.string().nullable(),isDefault:z.boolean()}).nullable().optional(),
  actions:z.array(z.string()), extensions:taskcupRecord(z.string(), z.unknown()).optional(),
});

export * from './move-schemas';
