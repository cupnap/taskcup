import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { z } from 'zod';
import { idSchema, nameSchema } from '../../common';
import { directoryRoleIdSchema } from '../permission-directory/schemas';
import {localeSchema} from '../localization/schemas';

export const queryFilterShareSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('private')}).strict(),
  z.object({kind: z.literal('public'),id:idSchema.optional()}).strict(),
  z.object({kind: z.literal('all')}).strict(),
  z.object({kind: z.literal('project'), id: idSchema}).strict(),
  z.object({kind: z.literal('group'), id: idSchema}).strict(),
]);
export type QueryFilterShare = z.infer<typeof queryFilterShareSchema>;

const access = z.enum(['view', 'edit']);
const queryFilterPermissionSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('all'), access}).strict(),
  z.object({kind: z.literal('public'), access: z.literal('view')}).strict(),
  z.object({kind: z.literal('user'), id: idSchema, access}).strict(),
  z.object({kind: z.literal('group'), id: idSchema, access}).strict(),
  z.object({kind: z.literal('project'), id: idSchema, access}).strict(),
  z.object({kind: z.literal('role'), projectId: idSchema, roleId: directoryRoleIdSchema, access}).strict(),
]);
export type QueryFilterPermission = z.infer<typeof queryFilterPermissionSchema>;
const permissions = z.array(queryFilterPermissionSchema).max(50).refine(grants => {
  const keys = grants.map(grant => {
    if (grant.kind === 'role') return grant.kind + ':' + grant.projectId.toLowerCase() + ':' + grant.roleId.toLowerCase();
    return 'id' in grant ? grant.kind + ':' + grant.id.toLowerCase() : grant.kind;
  });
  return new Set(keys).size === keys.length;
});

const queryText = z.string().max(8192).regex(/^[^\0]*$/);
export const queryExportColumn = z.enum([
  'key','title','status','type','priority','assignee','updatedAt','labels','dueDate',
  'author','createdAt','resolvedAt','number',
]);
export type QueryExportColumn = z.infer<typeof queryExportColumn>;
const customColumn = z.custom<`cf[${string}]`>(value =>
  typeof value === 'string' && /^cf\[[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\]$/.test(value),
);
const queryColumnSchema = taskcupUnion([queryExportColumn, z.enum([
  'sprint', 'component', 'fixVersion', 'affectedVersion', 'attachments',
  'originalEstimate', 'remainingEstimate', 'timeSpent', 'workRatio', 'storyPoints', 'resolution',
  'aggregateOriginalEstimate', 'aggregateRemainingEstimate', 'aggregateTimeSpent',
  'worklogAuthor', 'worklogDate', 'worklogComment', 'team', 'hierarchyLevel', 'targetStart', 'targetEnd', 'category', 'issueCategory', 'goals',
  'formCount', 'openFormCount', 'submittedFormCount', 'lockedFormCount',
]), customColumn]);
export type QueryColumn = z.infer<typeof queryColumnSchema>;
export type QueryCell = string | number | string[] | null;
export const defaultQueryColumns: readonly QueryColumn[] = ['key', 'title'];
export const queryColumnLimit = 50;
const queryColumnsSchema = z.array(queryColumnSchema).min(1).max(queryColumnLimit)
  .refine(columns => new Set(columns).size === columns.length);
export const queryColumnsParam = taskcupPipeline(taskcupPipeline(z.string().max(41 * queryColumnLimit)
  .transform(input => input.split(','))).pipe(queryColumnsSchema));

export const queryFilterCreateSchema = z.object({
  name: nameSchema, q: queryText, share: queryFilterShareSchema.optional(), columns: queryColumnsSchema.optional(),
  permissions: permissions.optional(),
}).strict();
export const queryFilterUpdateSchema = queryFilterCreateSchema.partial().extend({
  share: queryFilterShareSchema.optional(), favorite: z.boolean().optional(), subscribed: z.boolean().optional(),
}).refine(patch => Object.keys(patch).length > 0);
export const querySavedFilterSchema = z.object({
  id: idSchema, ownerId: idSchema, name: nameSchema, q: queryText,
  share: queryFilterShareSchema, favorite: z.boolean(), subscribed: z.boolean(), columns: queryColumnsSchema,
  permissions: permissions.optional(), canEdit: z.boolean().optional(), canManageSharing: z.boolean().optional(),
  canTransfer: z.boolean().optional(),
});
export type QuerySavedFilter = z.infer<typeof querySavedFilterSchema>;
export const queryFilterOwnerSchema = z.object({ownerId: idSchema}).strict();
export const queryFilterOperationSchema = z.enum(['created', 'updated', 'deleted', 'owner-transferred']);
export const queryAdminFilterSchema = querySavedFilterSchema.pick({id: true, name: true, ownerId: true})
  .extend({ownerName: z.string()});
export const querySystemFilterIdSchema = z.enum([
  'my-open', 'reported-by-me', 'all', 'open', 'done', 'viewed-recently', 'created-recently', 'resolved-recently', 'updated-recently',
]);
export const querySystemFilterSchema = z.object({id: querySystemFilterIdSchema, q: queryText}).strict();
export type QuerySystemFilter = z.infer<typeof querySystemFilterSchema>;
export const queryExportSchema = z.object({
  filterId:idSchema.optional(),q: queryText.default(''),
  columns: queryColumnsParam.prefault(defaultQueryColumns.join(',')), locale: localeSchema.optional(),
}).strict();

export const queryExportPolicyInput = queryExportSchema.pick({filterId: true}).extend({q: queryText.optional()});
export const queryExportPolicySchema = z.object({scope: z.enum(['full', 'partial', 'blocked'])}).strict();
export type QueryExportPolicy = z.infer<typeof queryExportPolicySchema>;
