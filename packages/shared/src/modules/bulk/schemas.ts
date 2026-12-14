import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck} from '../../validation';
import type {Action} from '../../access';
import {idSchema} from '../../common';
import {componentIdsSchema} from '../components/schemas';
import {createIssueSchema, issueKeySchema, updateIssueFieldsSchema} from '../issue/schemas';
import {issueVersionIdsSchema} from '../releases/schemas';
import {issueOpsMoveSchema} from '../issue-ops/move-schemas';
import {bulkTaskKindSchema} from './kinds';

export const bulkIssueReferenceSchema = taskcupUnion([
  taskcupPipeline(idSchema.transform(value => value.toLowerCase())), issueKeySchema,
]);

const fields = updateIssueFieldsSchema.omit({statusId:true, descriptionVersion:true});
const editFields = fields.omit({resolutionId:true})
  .refine(value => Object.keys(value).length > 0, 'Select at least one field');
const collectionMode = z.enum(['add','replace','remove']);
const collectionChange = (values: z.ZodType<string[]>) => taskcupUnion([
  z.object({mode:z.literal('clear')}).strict(),
  z.object({mode:collectionMode,values:values.refine(items => items.length > 0, 'Select one or more values')}).strict(),
]);
const watcherIds = taskcupPipeline(z.array(taskcupPipeline(idSchema.transform(id => id.toLowerCase()))).max(100)
  .transform(ids => [...new Set(ids)]));
const editCollections = z.object({
  labels:collectionChange(fields.shape.labels.unwrap()).optional(),
  components:collectionChange(componentIdsSchema).optional(),
  fixVersions:collectionChange(issueVersionIdsSchema).optional(),
  affectedVersions:collectionChange(issueVersionIdsSchema).optional(),
  watchers:collectionChange(watcherIds).optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'Select at least one collection');
export type BulkEditCollections = z.output<typeof editCollections>;
export type BulkCollectionChange = z.output<ReturnType<typeof collectionChange>>;
export type BulkCollectionMode = BulkCollectionChange['mode'];

const transitionFields = fields.omit({typeId:true, parentId:true, securityLevelId:true});
const perIssueTransition = z.object({statusId:idSchema,fields:transitionFields.optional()}).strict();
const overrides = <T extends z.ZodTypeAny>(schema: T) => taskcupRecord(taskcupPipeline(idSchema.transform(value => value.toLowerCase())),schema)
  .refine(values => Object.keys(values).length <= 1000).optional();

export const bulkOperationSchema = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('edit'),fields:editFields.optional(),collections:editCollections.optional()}).strict(),
  z.object({kind:z.literal('transition'),...perIssueTransition.shape,overrides:overrides(perIssueTransition)}).strict(),
  z.object({kind:z.literal('move'),destination:issueOpsMoveSchema,overrides:overrides(issueOpsMoveSchema)}).strict(),
  z.object({kind:z.literal('delete')}).strict(),
  z.object({kind:z.literal('archive')}).strict(),
  z.object({kind:z.literal('watch')}).strict(),
  z.object({kind:z.literal('unwatch')}).strict(),
]).superRefine((operation, ctx) => {
  if (operation.kind !== 'edit') return;
  const {fields,collections} = operation;
  if (!fields && !collections) {
    ctx.addIssue({code:'custom',path:['fields'],message:'Select at least one field'});
    return;
  }
  for (const key of ['labels','components','fixVersions','affectedVersions'] as const) {
    const replacement = key === 'labels' ? fields?.labels : fields?.extensions?.[key];
    if (collections?.[key] && replacement !== undefined)
      ctx.addIssue({code:'custom',path:['collections',key],message:'Use one change per field'});
  }
});

export const bulkSelectionSchema = taskcupUnion([
  z.object({issues:z.array(bulkIssueReferenceSchema).min(1).max(1000)}).strict(),
  z.object({tql:z.string().trim().max(20000),filterId:idSchema.optional()}).strict(),
]);
const selectionItem = z.object({
  id:idSchema,key:issueKeySchema,title:z.string(),projectId:idSchema,typeId:idSchema,statusId:idSchema,
});
export const bulkSelectionPreviewSchema = z.object({items:z.array(selectionItem),canSuppress:z.boolean()});
export type BulkSelectionPreview = z.output<typeof bulkSelectionPreviewSchema>;

export const bulkTaskInputSchema = z.object({
  selection:bulkSelectionSchema,operation:bulkOperationSchema,notify:z.boolean().default(true),
}).strict();

export const bulkTaskStateSchema = z.enum(['queued','running','completed','failed','cancelled']);
const timestamp = z.string().check(dateTimeCheck);
export const bulkTaskSchema = z.object({
  id:idSchema,
  kind:bulkTaskKindSchema,
  state:bulkTaskStateSchema,
  total:taskcupNumber().int().nonnegative(),
  processed:taskcupNumber().int().nonnegative(),
  succeeded:taskcupNumber().int().nonnegative(),
  createdAt:timestamp,
  updatedAt:timestamp,
  results:z.array(z.object({
    index:taskcupNumber().int().nonnegative(),
    key:issueKeySchema.optional(),
    errorCode:z.string().optional(),
  })),
});

export const bulkFetchSchema = z.object({issues:z.array(bulkIssueReferenceSchema).min(1).max(100)}).strict();
export const bulkCreateSchema = z.object({
  items:z.array(z.object({projectId:idSchema, fields:createIssueSchema.omit({captcha:true})}).strict()).min(1).max(50),
  notify:z.boolean().default(true),
}).strict();

export type BulkSelection = z.output<typeof bulkSelectionSchema>;
export type BulkOperation = z.output<typeof bulkOperationSchema>;
export type BulkTaskInput = z.output<typeof bulkTaskInputSchema>;
export type BulkTask = z.output<typeof bulkTaskSchema>;

// Project actions behind each bulk operation that changes a work item. Watching needs only
// read access, so it does not make a work item selectable on its own.
export const bulkKindActions = {
  edit: ['issue.edit','issue.assign'],
  transition: ['issue.transition'],
  move: ['issue-ops.move'],
  delete: ['issue.delete'],
  archive: ['issue-ops.archive'],
} as const satisfies Partial<Record<z.output<typeof bulkTaskKindSchema>, readonly Action[]>>;
export type BulkChangeAction = typeof bulkKindActions[keyof typeof bulkKindActions][number];
export const bulkChangeActions: readonly BulkChangeAction[] = [...new Set(Object.values(bulkKindActions).flat())];
export function canBulkChange(allows: (action: BulkChangeAction) => boolean) {
  return bulkChangeActions.some(allows);
}
