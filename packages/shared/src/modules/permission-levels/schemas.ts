import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema, nameSchema} from '../../common';
import {permissionPrincipalSchema} from '../permissions/schemas';

export const createPermissionLevelSchema = z.object({
  name: nameSchema,
  principals: z.array(permissionPrincipalSchema).max(1024),
}).strict();
export const updatePermissionLevelSchema = createPermissionLevelSchema.partial()
  .refine(value => value.name !== undefined || value.principals !== undefined);
export const setIssueLevelSchema = z.object({levelId: idSchema.nullable()}).strict();
export type PermissionLevel = z.infer<typeof createPermissionLevelSchema> & {id: string; description?: string};
export type IssueLevelSelection = {
  levelId: string | null;
  level: Pick<PermissionLevel,'id'|'name'> | null;
  levels: Pick<PermissionLevel,'id'|'name'>[];
};

const securityId = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const securityName = nameSchema.regex(/^[^\p{Cs}\r\n]*$/u);
const securityDescription = z.string().trim().max(2000).regex(/^[^\0\p{Cs}]*$/u);
const securitySchemeVersion = taskcupNumber().int().positive().max(2147483647);
export const issueSecuritySchemeLevelSchema = createPermissionLevelSchema.extend({
  id: securityId,
  name: securityName,
  description: securityDescription.optional(),
});
const issueSecuritySchemeConfiguration = z.object({
  name: securityName,
  description: securityDescription,
  levels: z.array(issueSecuritySchemeLevelSchema).max(100),
  defaultLevelId: securityId.nullable(),
}).strict();
function validateSchemeLevels(configuration: z.infer<typeof issueSecuritySchemeConfiguration>, ctx: z.RefinementCtx) {
  const {levels, defaultLevelId} = configuration;
  const ids = new Set(levels.map(({id}) => id));
  const names = new Set(levels.map(({name}) => name));
  if (ids.size !== levels.length || names.size !== levels.length)
    ctx.addIssue({code: 'custom', path: ['levels'], message: 'Security levels must have unique IDs and names'});
  if (defaultLevelId && !ids.has(defaultLevelId))
    ctx.addIssue({code: 'custom', path: ['defaultLevelId'], message: 'Choose a level from this security scheme'});
}
const replacements = taskcupRecord(securityId, securityId.nullable())
  .refine(map => Object.keys(map).length <= 1024, 'Too many security level replacements').default({});
export const createIssueSecuritySchemeSchema = issueSecuritySchemeConfiguration.superRefine(validateSchemeLevels);
export const updateIssueSecuritySchemeSchema = issueSecuritySchemeConfiguration
  .extend({version: securitySchemeVersion, replacements}).superRefine(validateSchemeLevels);
export const issueSecuritySchemeSchema = issueSecuritySchemeConfiguration.extend({
  id: securityId, version: securitySchemeVersion, projectCount: taskcupNumber().int().nonnegative(),
  migrationId: securityId.nullable(),
});
export const attachIssueSecuritySchemeSchema = z.object({schemeId: securityId.nullable(), replacements}).strict();
export const issueSecurityAssociationSchema = z.object({
  schemeId: securityId.nullable(), name: z.string().nullable(),
  defaultLevelId: securityId.nullable(), migrationId: securityId.nullable(),
}).strict();
export const issueSecurityCreationOptionsSchema = z.object({
  defaultLevelId: securityId.nullable(),
  levels: z.array(z.object({id: securityId, name: z.string()})),
  canSet: z.boolean(),
}).strict();
export const issueSecurityImpactInputSchema = z.object({schemeId: securityId}).strict();
export const issueSecurityImpactSchema = z.object({
  levels: z.array(z.object({id: securityId, name: z.string()})),
}).strict();
export const issueSecurityMigrationSchema = z.object({
  id: securityId,
  state: z.enum(['queued', 'running', 'completed', 'failed']),
  processed: taskcupNumber().int().nonnegative(),
  errorCode: z.string().nullable(),
}).strict();

export type IssueSecuritySchemeLevel = z.infer<typeof issueSecuritySchemeLevelSchema>;
export type IssueSecurityScheme = z.infer<typeof issueSecuritySchemeSchema>;
export type IssueSecurityAssociation = z.infer<typeof issueSecurityAssociationSchema>;
export type IssueSecurityCreationOptions = z.infer<typeof issueSecurityCreationOptionsSchema>;
export type IssueSecurityImpact = z.infer<typeof issueSecurityImpactSchema>;
export type IssueSecurityMigration = z.infer<typeof issueSecurityMigrationSchema>;
