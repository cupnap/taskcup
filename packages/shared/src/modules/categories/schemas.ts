import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, nameSchema} from '../../common';

export const categoryIdSchema = taskcupPipeline(idSchema.transform(id => id.toLowerCase()));
const categoryName = nameSchema.regex(/^[^\p{Cs}\r\n]*$/u);
const categoryColor = taskcupPipeline(z.string().regex(/^#[a-fA-F0-9]{6}$/).transform(value => value.toLowerCase()));
export const categoryVersionSchema = taskcupNumber().int().positive().max(2147483647);
export const categoryInputSchema = z.object({name: categoryName, color: categoryColor}).strict();
export const categoryPatchSchema = categoryInputSchema.partial().extend({version: categoryVersionSchema}).strict()
  .refine(({name, color}) => name !== undefined || color !== undefined, 'Provide a name or a color');
export const categoryRetireSchema = z.object({version: categoryVersionSchema}).strict();
export const categorySelectionSchema = categoryIdSchema.nullable().describe('Category in the work item project. Set null to clear the field.');
export const categoryEditSchema = taskcupUnion([
  categorySelectionSchema,
  z.object({
    category: categorySelectionSchema,
    original: categoryIdSchema.nullable().describe('Category read when the editor opened. A mismatch returns 409.'),
  }).strict(),
]);
export const categoryOptionSchema = categoryInputSchema.extend({id: categoryIdSchema});
export const categoryViewSchema = categoryOptionSchema.extend({
  version: categoryVersionSchema,
  retiring: z.boolean(),
  issueCount: taskcupNumber().int().nonnegative(),
});
export const categoryTransferSchema = z.object({
  id: categoryIdSchema,
  categoryId: categoryIdSchema,
  state: z.enum(['queued', 'running', 'completed', 'failed']),
  remaining: taskcupNumber().int().nonnegative(),
});

export type CategoryOption = z.infer<typeof categoryOptionSchema>;
export type IssueCategory = z.infer<typeof categoryViewSchema>;
export type CategoryInput = z.infer<typeof categoryInputSchema>;
export type CategoryPatch = z.infer<typeof categoryPatchSchema>;
export type CategoryTransfer = z.infer<typeof categoryTransferSchema>;
