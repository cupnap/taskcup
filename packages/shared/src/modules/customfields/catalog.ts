import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'customfields.manage': { audit:true, tokenScope: 'project:admin', additionalTokenScopes: ['project:fields'],scope: 'project', roles: ['admin'], sysadmin: true},
  'customfields.global': { audit:true, tokenScope: 'system:admin',scope: 'global', sysadmin: true},
} as const;
export const events = {
  'customfields.definition.changed': z.object({
    projectId: idSchema.optional(),
    actorId: idSchema.optional(),
    fieldId: idSchema,
    operation: z.enum(['created','updated','deleted']),
  }),
  'customfields.context.changed': z.object({
    projectId: idSchema.optional(),
    actorId: idSchema.optional(),
    fieldId: idSchema,
    contextId: idSchema,
    operation: z.enum(['created','updated','deleted']),
  }),
  'customfields.configuration.changed': z.object({
    projectId: idSchema.optional(),
    actorId: idSchema.optional(),
    configurationId: idSchema.optional(),
    schemeId: idSchema.optional(),
    operation: z.enum(['created','updated','deleted','assigned']),
  }),
  'customfields.values.changed': z.object({
    projectId: idSchema,
    issueId: idSchema,
    actorId: idSchema.optional(),
    fieldIds: z.array(idSchema),
  }),
  'customfields.values.backfilled':z.object({
    projectId:idSchema.optional(),
    actorId:idSchema,
    fieldId:idSchema,
  }),
};

export const publicEvents = [
  'customfields.values.changed',
  'customfields.values.backfilled',
  'customfields.definition.changed',
  'customfields.context.changed',
  'customfields.configuration.changed',
] as const satisfies readonly (keyof typeof events)[];
