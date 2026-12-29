import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck, ipSchema} from '../../validation';
import { idSchema, nameSchema, pageSchema } from '../../common';
import {localeSchema} from '../localization/schemas';

// Each scope opens one project feature. project:admin includes all of them, and none includes
// project membership, permissions or settings.
export const projectFunctionScopes = [
  'project:releases', 'project:components', 'project:boards', 'project:goals', 'project:forms', 'project:reports', 'project:fields',
] as const;
export const tokenScopeSchema = z.enum([
  'read', 'write', 'project:admin', 'system:admin', 'directory:admin', 'monitoring', 'directory:provision', ...projectFunctionScopes,
]);
export type TokenScope = z.infer<typeof tokenScopeSchema>;
export const createApiTokenSchema = z.object({
  name: nameSchema,
  scopes: z.array(tokenScopeSchema).min(1).max(tokenScopeSchema.options.length).refine(items => new Set(items).size === items.length),
  days: taskcupNumber().int().min(1).max(365).default(90),
}).strict();
export const adminTokenPageSchema = pageSchema.extend({ownerId: idSchema.optional()});
export const createServiceAccountSchema = z.object({name: nameSchema}).strict();
export const updateServiceAccountSchema = z.object({active:z.boolean()}).strict();
export const apiTokenInfoSchema = z.object({
  id:idSchema, ownerId:idSchema, name:nameSchema, scopes:z.array(tokenScopeSchema),
  createdAt:z.string().check(dateTimeCheck), expiresAt:z.string().check(dateTimeCheck),
  lastUsedAt:z.string().check(dateTimeCheck).nullable(), lastUsedIp:ipSchema.nullable(),
}).strict();
export type ApiTokenInfo = z.infer<typeof apiTokenInfoSchema>;
export const issuedApiTokenSchema = apiTokenInfoSchema.extend({
  secret:z.string().regex(/^trk_[A-Za-z0-9_-]{43}$/).describe('Shown once when the token is created.'),
});
export const serviceAccountSchema = z.object({
  id:idSchema, name:nameSchema, email:z.string().email(), serviceAccount:z.literal(true),
  active:z.boolean(), status:z.enum(['inactive','active']), sysadmin:z.literal(false),
  language:localeSchema, theme:z.enum(['system','light','dark']), timeZone:z.string(),
}).strict();
