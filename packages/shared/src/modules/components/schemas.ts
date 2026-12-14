import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, nameSchema, searchPageSchema} from '../../common';

export const componentIdSchema = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
export const componentIdsSchema = taskcupPipeline(z.array(componentIdSchema).max(100)
  .transform(ids => [...new Set(ids)].sort()));
export const componentDefaultAssigneeSchema = z.enum(['projectDefault', 'projectLead', 'componentLead', 'unassigned']);
export const componentOperationSchema = z.enum(['created', 'updated', 'archived', 'restored', 'merged', 'deleted', 'settings']);

const editable = z.object({
  name: nameSchema,
  description: z.string().trim().max(2000).regex(/^[^\0]*$/),
  leadId: componentIdSchema.nullable(),
  defaultAssignee: componentDefaultAssigneeSchema,
});

export const componentCreateSchema = editable.extend({
  description: editable.shape.description.default(''),
  leadId: editable.shape.leadId.default(null),
  defaultAssignee: editable.shape.defaultAssignee.default('projectDefault'),
}).strict();
export const componentPatchSchema = editable.extend({archived: z.boolean()}).partial().strict()
  .refine(value => Object.keys(value).length > 0, 'At least one field is required');
export const componentMergeSchema = z.object({targetId: componentIdSchema}).strict();

export const componentOptionSchema = z.object({id: idSchema, name: z.string()});
export type ComponentOption = z.infer<typeof componentOptionSchema>;
export const issueComponentSchema = componentOptionSchema.extend({archived: z.boolean()});
export const componentViewSchema = editable.extend({
  id: idSchema,
  archived: z.boolean(),
  leadName: z.string().nullable(),
  leadUnassignable: z.boolean().describe('The component lead is the default assignee and cannot currently be assigned issues'),
  issueCount: taskcupNumber().int().nonnegative(),
  transferId: idSchema.nullable(),
});
export const componentPageSchema = searchPageSchema.extend({
  state: z.enum(['all', 'active', 'archived']).default('all'),
});
export const componentProjectSettingsSchema = z.object({
  projectDefaultAssignee: z.enum(['projectLead', 'unassigned']),
}).strict();

export type IssueComponent = z.infer<typeof issueComponentSchema>;
export type ProjectComponent = z.infer<typeof componentViewSchema>;
export type ComponentCreate = z.output<typeof componentCreateSchema>;
export type ComponentPatch = z.output<typeof componentPatchSchema>;
export type ComponentPage = z.output<typeof componentPageSchema>;
export type ComponentProjectSettings = z.infer<typeof componentProjectSettingsSchema>;

export const componentTransferSchema = z.object({
  id: componentIdSchema.describe('The source component ID'),
  transferId: idSchema,
  state: z.enum(['queued', 'running', 'completed', 'failed']),
});
export type ComponentTransfer = z.infer<typeof componentTransferSchema>;
