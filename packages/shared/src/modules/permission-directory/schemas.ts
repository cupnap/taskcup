import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {idSchema, nameSchema} from '../../common';
import {roleSchema} from '../members/schemas';

export const directoryKindSchema = z.enum(['groups', 'roles', 'users', 'accounts']);
export const directoryCreateSchema = z.object({name: nameSchema}).strict();
export const directoryRoleIdSchema = taskcupUnion([roleSchema, idSchema]);
export const directoryAssignmentSchema = z.object({
  roleId: directoryRoleIdSchema,
  kind: z.enum(['group', 'user']),
  subjectId: idSchema,
}).strict();

export type DirectoryEntry = {id: string; name: string};
export type DirectoryAssignment = DirectoryEntry & z.infer<typeof directoryAssignmentSchema> & {roleName: string};

export const directoryEntrySchema = z.object({id: z.string(), name: nameSchema}).strict();
export const directoryGroupSchema = directoryEntrySchema.extend({
  id: idSchema, defaultAccess: z.boolean(), productAccess: z.boolean(), managed: z.boolean().optional(),
});
export const directoryGroupPatchSchema = z.object({
  name: nameSchema.optional(), defaultAccess: z.boolean().optional(), productAccess: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export const directoryProductPolicySchema = z.object({required: z.boolean()}).strict();
export const directoryGlobalGrantActionSchema = z.enum([
  'permission-directory.people.browse', 'permission-directory.shared.create', 'permission-directory.bulk.change',
  'permission-directory.subscriptions.manage', 'permission-directory.users.admin', 'permission-directory.product.admin',
]);
const directoryIds = z.array(idSchema).max(1000).refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length);
export const directoryGlobalGrantPatchSchema = z.object({allUsers: z.boolean(), groupIds: directoryIds}).strict();
export const directoryGlobalGrantSchema = directoryGlobalGrantPatchSchema.extend({
  action: directoryGlobalGrantActionSchema, groups: z.array(directoryEntrySchema),
});
export const directoryDelegationPatchSchema = z.object({userIds: directoryIds}).strict();
export const directoryDelegationSchema = directoryDelegationPatchSchema.extend({users: z.array(directoryEntrySchema)});

export type DirectoryGroup = z.infer<typeof directoryGroupSchema>;
export type DirectoryGlobalGrant = z.infer<typeof directoryGlobalGrantSchema>;
